import { userInfo } from "node:os";
import { pathToFileURL } from "node:url";
import type pg from "pg";
import { isUuidV7 } from "../admin/catalog.dto.js";
import type { StoredEvent } from "@olb/contract/domain";
import { AuditLog } from "../audit/audit-log.service.js";
import { PostgresAuditStore } from "../audit/audit.store.js";
import { redactEventFields } from "../privacy/free-text.js";
import { createPool, poolSslOptions } from "../store/pg.js";

/**
 * Physical purge for ADR 0013 decision 6.
 *
 * Redaction is a read-time projection: `event_redactions` hides free text from
 * every API audience while the original value stays in `events.body`. This
 * operator-only procedure rewrites those bodies in place with `[redacted]`,
 * inside one transaction that opts into the append-only guard:
 *
 *   SET LOCAL olb.event_purge = 'on'
 *
 * It is deliberately not an HTTP endpoint. Run it after the retention window
 * when a legal erasure request must erase the stored value; backups keep the
 * original until they are rotated (see README "Event purges").
 */
export interface PurgeRedactedEventsOptions {
  dryRun: boolean;
  confirm: boolean;
  /** Operator label for the audit trail; never an email or a person name. */
  actor: string;
  gameId?: string;
}

export interface PurgeRedactedEventsSummary {
  gamesScanned: number;
  eventsScanned: number;
  redactionRows: number;
  eventsUpdated: number;
  missingEvents: number;
}

interface RedactionRow {
  event_id: string;
  field_path: string;
}

interface EventRow {
  seq: number;
  body: StoredEvent;
}

const ACTOR_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** Trims and validates the operator label used in purge audit rows. */
export function normalizePurgeActor(value: string): string {
  const actor = value.trim();
  if (!ACTOR_PATTERN.test(actor)) {
    throw new Error(
      "--actor must be 1-64 characters of letters, digits, dot, underscore or dash",
    );
  }
  return actor;
}

export async function purgeRedactedEvents(
  pool: pg.Pool,
  options: PurgeRedactedEventsOptions,
): Promise<PurgeRedactedEventsSummary> {
  if (!options.dryRun && !options.confirm) {
    throw new Error(
      "refusing to rewrite event bodies without --confirm; re-run with --dry-run to inspect",
    );
  }
  if (options.gameId !== undefined && !isUuidV7(options.gameId)) {
    throw new Error(`--game must be a UUIDv7, got "${options.gameId}"`);
  }
  const actor = normalizePurgeActor(options.actor);

  const summary: PurgeRedactedEventsSummary = {
    gamesScanned: 0,
    eventsScanned: 0,
    redactionRows: 0,
    eventsUpdated: 0,
    missingEvents: 0,
  };

  const gameFilter = options.gameId === undefined ? "" : "AND er.game_id = $1";
  const params = options.gameId === undefined ? [] : [options.gameId];
  const { rows: gameRows } = await pool.query<{ game_id: string }>(
    `SELECT DISTINCT er.game_id
       FROM event_redactions er
      WHERE true ${gameFilter}
      ORDER BY er.game_id`,
    params,
  );

  const updates: Array<{ gameId: string; seq: number; body: StoredEvent }> = [];
  for (const { game_id: gameId } of gameRows) {
    summary.gamesScanned += 1;
    const [{ rows: redactionRows }, { rows: eventRows }] = await Promise.all([
      pool.query<RedactionRow>(
        `SELECT event_id, field_path
           FROM event_redactions
          WHERE game_id = $1
          ORDER BY event_id, field_path`,
        [gameId],
      ),
      pool.query<EventRow>(
        `SELECT seq, body FROM events WHERE game_id = $1 ORDER BY seq`,
        [gameId],
      ),
    ]);
    summary.eventsScanned += eventRows.length;
    summary.redactionRows += redactionRows.length;

    const fieldsByEvent = new Map<string, string[]>();
    for (const row of redactionRows) {
      const fields = fieldsByEvent.get(row.event_id) ?? [];
      fields.push(row.field_path);
      fieldsByEvent.set(row.event_id, fields);
    }

    const eventById = new Map(eventRows.map((row) => [row.body.id, row]));
    for (const [eventId, fields] of fieldsByEvent) {
      const event = eventById.get(eventId);
      if (event === undefined) {
        summary.missingEvents += 1;
        continue;
      }
      const body = redactEventFields(event.body, fields);
      if (JSON.stringify(body) === JSON.stringify(event.body)) continue;
      updates.push({ gameId, seq: event.seq, body });
    }
  }

  if (options.dryRun || updates.length === 0) {
    return { ...summary, eventsUpdated: options.dryRun ? updates.length : 0 };
  }

  const updatedByGame = new Map<string, number>();
  for (const update of updates) {
    updatedByGame.set(update.gameId, (updatedByGame.get(update.gameId) ?? 0) + 1);
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL olb.event_purge = 'on'`);
    // A purge is a short maintenance window, not an unbounded batch job.
    // Bound waiting for locks and the total statement time on this client.
    await client.query(`SET LOCAL lock_timeout = '10s'`);
    await client.query(`SET LOCAL statement_timeout = '5min'`);
    // Resolve ownership in the same transaction and snapshot as the rewrite.
    // An org-less game is purged and audited with organization_id NULL: the
    // operator requested erasure for a game the catalog cannot attribute.
    const { rows: organizationRows } = await client.query<{
      id: string;
      organization_id: string | null;
    }>(
      `SELECT g.id,
              COALESCE(g.organization_id, s.organization_id, cs.organization_id)
                AS organization_id
         FROM games g
         LEFT JOIN seasons s ON s.id = g.season_id
         LEFT JOIN competitions c ON c.id = g.competition_id
         LEFT JOIN seasons cs ON cs.id = c.season_id
        WHERE g.id = ANY($1::uuid[])
        FOR UPDATE OF g`,
      [[...updatedByGame.keys()]],
    );
    const organizationByGame = new Map(
      organizationRows.map((row) => [row.id, row.organization_id]),
    );
    for (const update of updates) {
      const { rowCount } = await client.query(
        `UPDATE events SET body = $3::jsonb WHERE game_id = $1 AND seq = $2`,
        [update.gameId, update.seq, JSON.stringify(update.body)],
      );
      if (rowCount !== 1) {
        throw new Error(
          `event ${update.gameId}/${update.seq} disappeared during purge`,
        );
      }
      summary.eventsUpdated += 1;
    }

    const audit = new AuditLog(new PostgresAuditStore(client));
    for (const [gameId, eventCount] of updatedByGame) {
      await audit.record({
        actorUserId: null,
        organizationId: organizationByGame.get(gameId) ?? null,
        action: "event.purge",
        targetType: "game",
        targetId: gameId,
        metadata: {
          events: eventCount,
          actor,
          organization: organizationByGame.get(gameId) ?? "none",
        },
      });
    }
    await client.query("COMMIT");
    return summary;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

type ParsedArgs = Omit<PurgeRedactedEventsOptions, "actor"> & { actor?: string };

export function parsePurgeArgs(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = { dryRun: false, confirm: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--dry-run") parsed.dryRun = true;
    else if (arg === "--confirm") parsed.confirm = true;
    else if (arg === "--game") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error("--game requires a value");
      parsed.gameId = value;
      index += 1;
    } else if (arg.startsWith("--game=")) parsed.gameId = arg.slice("--game=".length);
    else if (arg === "--actor") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error("--actor requires a value");
      parsed.actor = value;
      index += 1;
    } else if (arg.startsWith("--actor=")) parsed.actor = arg.slice("--actor=".length);
    else throw new Error(`unknown argument: ${arg}`);
  }
  return parsed;
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  const options = parsePurgeArgs(process.argv.slice(2));
  let actor: string;
  try {
    actor = normalizePurgeActor(options.actor ?? userInfo().username);
  } catch (error) {
    if (options.actor === undefined) {
      throw new Error(
        `the default OS username cannot be used as --actor; pass --actor <label> (${error instanceof Error ? error.message : String(error)})`,
        { cause: error },
      );
    }
    throw error;
  }
  const pool = createPool(url, poolSslOptions());
  try {
    const summary = await purgeRedactedEvents(pool, { ...options, actor });
    const verb = options.dryRun ? "would purge" : "purged";
    console.log(
      `${verb} ${summary.eventsUpdated} event(s) in ${summary.gamesScanned} game(s); ` +
        `${summary.redactionRows} redaction row(s), ${summary.eventsScanned} event(s) scanned` +
        (summary.missingEvents > 0
          ? `, ${summary.missingEvents} redaction row(s) pointed at missing events`
          : ""),
    );
    if (options.dryRun) console.log("dry run: no rows were written");
  } finally {
    await pool.end();
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main().catch((error: unknown) => {
    console.error(
      `events:purge-redacted failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  });
}
