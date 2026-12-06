import { PRIVATE_FIELDS } from "@olb/contract";
import type { StoredEvent } from "@olb/contract/domain";
import { PostgresAuditStore } from "../audit/audit.store.js";
import { uuidv7 } from "../domain/uuid7.js";
import { EventIdConflictError, GameNotFoundError } from "./errors.js";
import { isConnectionSource, type Queryable } from "./queryable.js";
import type {
  CreateEventRedactionInput,
  CreateGameInput,
  CreateProposalInput,
  EventRedactionRecord,
  EventStore,
  GameRecord,
  PrivateTextMatch,
  ProposalPayload,
  ProposalRecord,
  ProposalStatus,
} from "./store.js";
import type { StoreTransactionContext } from "./transaction.js";

interface GameRow {
  id: string;
  home_team: string;
  away_team: string;
  scheduled_start: Date | null;
  venue: string | null;
  created_at: Date;
  seq: number;
  organization_id: string | null;
}

function toRecord(row: GameRow): GameRecord {
  return {
    id: row.id,
    homeTeam: row.home_team,
    awayTeam: row.away_team,
    scheduledStart: row.scheduled_start ? row.scheduled_start.toISOString() : null,
    venue: row.venue,
    createdAt: row.created_at.toISOString(),
    lastSeq: row.seq,
    organizationId: row.organization_id,
  };
}

interface ProposalRow {
  id: string;
  game_id: string;
  created_at: Date;
  author: string;
  status: string;
  payload: ProposalPayload;
}

function toProposal(row: ProposalRow): ProposalRecord {
  return {
    id: row.id,
    gameId: row.game_id,
    createdAt: row.created_at.toISOString(),
    author: row.author,
    status: row.status as ProposalStatus,
    payload: row.payload,
  };
}

interface RedactionRow {
  event_id: string;
  game_id: string;
  field_path: string;
  reason: string;
  actor_user_id: string | null;
  created_at: Date;
}

function toRedaction(row: RedactionRow): EventRedactionRecord {
  return {
    eventId: row.event_id,
    gameId: row.game_id,
    fieldPath: row.field_path,
    reason: row.reason,
    actorUserId: row.actor_user_id,
    createdAt: row.created_at.toISOString(),
  };
}

/**
 * Postgres store. One writer per game is enforced by `SELECT ... FOR UPDATE`
 * on the games row, which is also the only place the next sequence number is
 * computed. Two API replicas can therefore append to the same game safely.
 *
 * The pool and the schema are owned by the application: migrations run once
 * at startup, never from this store.
 */
export class PostgresEventStore implements EventStore {
  readonly kind = "postgres" as const;

  constructor(
    private readonly db: Queryable,
    private readonly transactional = false,
  ) {}

  async createGame(input: CreateGameInput): Promise<GameRecord> {
    const { rows } = await this.db.query<GameRow>(
      `INSERT INTO games (id, home_team, away_team, scheduled_start, venue, created_at, organization_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, home_team, away_team, scheduled_start, venue, created_at, seq, organization_id`,
      [
        input.id,
        input.homeTeam,
        input.awayTeam,
        input.scheduledStart,
        input.venue,
        input.createdAt,
        input.organizationId ?? null,
      ],
    );
    return toRecord(rows[0]!);
  }

  async getGame(id: string): Promise<GameRecord | null> {
    const { rows } = await this.db.query<GameRow>(
      `SELECT id, home_team, away_team, scheduled_start, venue, created_at, seq, organization_id
         FROM games WHERE id = $1`,
      [id],
    );
    const row = rows[0];
    return row ? toRecord(row) : null;
  }

  async claimGame(id: string, organizationId: string): Promise<GameRecord | null> {
    const { rows } = await this.db.query<GameRow>(
      `UPDATE games SET organization_id = $2
        WHERE id = $1 AND organization_id IS NULL
      RETURNING id, home_team, away_team, scheduled_start, venue, created_at, seq, organization_id`,
      [id, organizationId],
    );
    return rows[0] ? toRecord(rows[0]) : null;
  }

  async listGames(options: { limit?: number; offset?: number } = {}): Promise<GameRecord[]> {
    const limit = options.limit ?? null;
    const offset = options.offset ?? 0;
    const { rows } = await this.db.query<GameRow>(
      `SELECT id, home_team, away_team, scheduled_start, venue, created_at, seq, organization_id
         FROM games ORDER BY created_at DESC, id DESC
         LIMIT $1 OFFSET $2`,
      [limit, offset],
    );
    return rows.map(toRecord);
  }

  async listAllGames(): Promise<GameRecord[]> {
    const { rows } = await this.db.query<GameRow>(
      `SELECT id, home_team, away_team, scheduled_start, venue, created_at, seq, organization_id
         FROM games ORDER BY created_at DESC, id DESC`,
    );
    return rows.map(toRecord);
  }

  async listGamesByOrganizations(
    organizationIds: readonly string[],
  ): Promise<GameRecord[]> {
    if (organizationIds.length === 0) return [];
    const { rows } = await this.db.query<GameRow>(
      `SELECT DISTINCT
              g.id, g.home_team, g.away_team, g.scheduled_start, g.venue,
              g.created_at, g.seq, g.organization_id
         FROM games g
         LEFT JOIN seasons s ON s.id = g.season_id
         LEFT JOIN competitions c ON c.id = g.competition_id
         LEFT JOIN seasons cs ON cs.id = c.season_id
         LEFT JOIN team_seasons hts ON hts.id = g.home_team_season_id
         LEFT JOIN seasons hs ON hs.id = hts.season_id
         LEFT JOIN team_seasons ats ON ats.id = g.away_team_season_id
         LEFT JOIN seasons asn ON asn.id = ats.season_id
        WHERE g.organization_id = ANY($1::uuid[])
           OR s.organization_id = ANY($1::uuid[])
           OR cs.organization_id = ANY($1::uuid[])
           OR hs.organization_id = ANY($1::uuid[])
           OR asn.organization_id = ANY($1::uuid[])
        ORDER BY g.created_at DESC, g.id DESC`,
      [organizationIds],
    );
    return rows.map(toRecord);
  }

  async countGames(): Promise<number> {
    const { rows } = await this.db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM games`,
    );
    return rows[0]?.count ?? 0;
  }

  async deleteGame(id: string): Promise<boolean> {
    const { rowCount } = await this.db.query(`DELETE FROM games WHERE id = $1`, [id]);
    return (rowCount ?? 0) > 0;
  }

  async append(
    gameId: string,
    build: (seq: number, events: readonly StoredEvent[]) => StoredEvent | Promise<StoredEvent>,
  ): Promise<StoredEvent> {
    return (await this.appendIdempotent(gameId, null, build)).event;
  }

  async appendIdempotent(
    gameId: string,
    eventId: string | null,
    build: (seq: number, events: readonly StoredEvent[]) => StoredEvent | Promise<StoredEvent>,
  ): Promise<{ event: StoredEvent; created: boolean }> {
    return this.inTransaction(async (db) => {
      const { rows } = await db.query<{ seq: number }>(
        `SELECT seq FROM games WHERE id = $1 FOR UPDATE`,
        [gameId],
      );
      const row = rows[0];
      if (!row) throw new GameNotFoundError(gameId);

      if (eventId !== null) {
        const stored = await this.findEventByIdUsing(db, eventId);
        if (stored !== null) {
          if (stored.gameId === gameId) return { event: stored.event, created: false };
          throw new EventIdConflictError(eventId, stored.gameId);
        }
      }

      const seq = row.seq + 1;
      // Read the applied suffix inside the row lock: validation must see the
      // same log this append will extend, even when another replica writes.
      const { rows: eventRows } = await db.query<{ body: StoredEvent }>(
        `SELECT body FROM events WHERE game_id = $1 ORDER BY seq ASC`,
        [gameId],
      );
      const event = await build(
        seq,
        eventRows.map((eventRow) => eventRow.body),
      );

      await db.query(`INSERT INTO events (game_id, seq, body) VALUES ($1, $2, $3)`, [
        gameId,
        seq,
        event,
      ]);
      await db.query(`UPDATE games SET seq = $2 WHERE id = $1`, [gameId, seq]);
      return { event, created: true };
    });
  }

  async listEvents(
    gameId: string,
    fromSeq: number,
    limit?: number,
  ): Promise<StoredEvent[]> {
    const { rows } = await this.db.query<{ body: StoredEvent }>(
      `SELECT body FROM events WHERE game_id = $1 AND seq >= $2 ORDER BY seq ASC
         LIMIT $3`,
      [gameId, fromSeq, limit ?? null],
    );
    return rows.map((row) => row.body);
  }

  async countEvents(gameId: string, fromSeq = 0): Promise<number> {
    const { rows } = await this.db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM events WHERE game_id = $1 AND seq >= $2`,
      [gameId, fromSeq],
    );
    return rows[0]?.count ?? 0;
  }

  async listEventsForGames(
    gameIds: readonly string[],
  ): Promise<Map<string, StoredEvent[]>> {
    const byGame = new Map<string, StoredEvent[]>(
      gameIds.map((gameId) => [gameId, []]),
    );
    if (gameIds.length === 0) return byGame;

    const { rows } = await this.db.query<{ game_id: string; body: StoredEvent }>(
      `SELECT game_id, body FROM events
        WHERE game_id = ANY($1::uuid[])
        ORDER BY game_id ASC, seq ASC`,
      [[...gameIds]],
    );
    for (const row of rows) {
      byGame.get(row.game_id)?.push(row.body);
    }
    return byGame;
  }

  async findEventById(id: string): Promise<StoredEvent | null> {
    return (await this.findEventByIdUsing(this.db, id))?.event ?? null;
  }

  private async findEventByIdUsing(
    db: Queryable,
    id: string,
  ): Promise<{ gameId: string; event: StoredEvent } | null> {
    const { rows } = await db.query<{ game_id: string; body: StoredEvent }>(
      `SELECT game_id, body FROM events WHERE body->>'id' = $1 LIMIT 1`,
      [id],
    );
    const row = rows[0];
    return row ? { gameId: row.game_id, event: row.body } : null;
  }

  async createProposal(input: CreateProposalInput): Promise<ProposalRecord> {
    const record: ProposalRecord = {
      id: uuidv7(),
      gameId: input.gameId,
      createdAt: new Date().toISOString(),
      author: input.author,
      status: "open",
      payload: input.payload,
    };
    const { rows } = await this.db.query<ProposalRow>(
      `INSERT INTO proposals (id, game_id, created_at, author, status, payload)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, game_id, created_at, author, status, payload`,
      [
        record.id,
        record.gameId,
        record.createdAt,
        record.author,
        record.status,
        record.payload,
      ],
    );
    return toProposal(rows[0]!);
  }

  async listProposals(gameId: string, status?: ProposalStatus): Promise<ProposalRecord[]> {
    const params: unknown[] = [gameId];
    let query = `SELECT id, game_id, created_at, author, status, payload
                   FROM proposals WHERE game_id = $1`;
    if (status !== undefined) {
      params.push(status);
      query += ` AND status = $2`;
    }
    query += ` ORDER BY created_at ASC, id ASC`;

    const { rows } = await this.db.query<ProposalRow>(query, params);
    return rows.map(toProposal);
  }

  async getProposal(id: string): Promise<ProposalRecord | null> {
    const { rows } = await this.db.query<ProposalRow>(
      `SELECT id, game_id, created_at, author, status, payload
         FROM proposals WHERE id = $1 LIMIT 1`,
      [id],
    );
    return rows[0] ? toProposal(rows[0]) : null;
  }

  async resolveProposal(id: string, status: ProposalStatus): Promise<ProposalRecord | null> {
    const { rows } = await this.db.query<ProposalRow>(
      `UPDATE proposals SET status = $2 WHERE id = $1 AND status = 'open'
       RETURNING id, game_id, created_at, author, status, payload`,
      [id, status],
    );
    return rows[0] ? toProposal(rows[0]) : null;
  }

  async listRedactions(gameId: string): Promise<EventRedactionRecord[]> {
    const { rows } = await this.db.query<RedactionRow>(
      `SELECT event_id, game_id, field_path, reason, actor_user_id, created_at
         FROM event_redactions WHERE game_id = $1
        ORDER BY event_id ASC, field_path ASC`,
      [gameId],
    );
    return rows.map(toRedaction);
  }

  async createRedactions(
    inputs: readonly CreateEventRedactionInput[],
  ): Promise<EventRedactionRecord[]> {
    if (inputs.length === 0) return [];
    return this.inTransaction(async (db) => {
      const created: EventRedactionRecord[] = [];
      for (const input of inputs) {
        const { rows } = await db.query<RedactionRow>(
          `INSERT INTO event_redactions
             (event_id, game_id, field_path, reason, actor_user_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING event_id, game_id, field_path, reason, actor_user_id, created_at`,
          [
            input.eventId,
            input.gameId,
            input.fieldPath,
            input.reason,
            input.actorUserId,
            input.createdAt,
          ],
        );
        created.push(toRedaction(rows[0]!));
      }
      return created;
    });
  }

  async searchPrivateEvents(
    organizationIds: readonly string[],
    needle: string,
    limit: number,
  ): Promise<PrivateTextMatch[]> {
    if (organizationIds.length === 0 || limit <= 0) return [];

    const params: unknown[] = [organizationIds, `%${escapeLike(needle)}%`];
    const conditions: string[] = [];
    for (const [type, paths] of Object.entries(PRIVATE_FIELDS)) {
      for (const path of paths) {
        const fieldPath = path.startsWith("payload.")
          ? `${type}.${path.slice("payload.".length)}`
          : `${type}.${path}`;
        const typeParam = params.push(type);
        const fieldParam = params.push(fieldPath);
        const value = jsonPathCondition(path);
        conditions.push(
          `(e.body->>'type' = $${typeParam} AND ${value}
            AND NOT EXISTS (
              SELECT 1 FROM event_redactions r
               WHERE r.game_id = e.game_id
                 AND r.event_id::text = e.body->>'id'
                 AND r.field_path = $${fieldParam}
            ))`,
        );
      }
    }
    const limitParam = params.push(limit);

    const { rows } = await this.db.query<{
      game_id: string;
      body: StoredEvent;
      redacted: string[];
    }>(
      `SELECT e.game_id, e.body,
              COALESCE((
                SELECT jsonb_agg(r.field_path)
                  FROM event_redactions r
                 WHERE r.game_id = e.game_id
                   AND r.event_id::text = e.body->>'id'
              ), '[]'::jsonb) AS redacted
         FROM events e
        WHERE e.game_id IN (
                SELECT g.id
                  FROM games g
                  LEFT JOIN seasons s ON s.id = g.season_id
                  LEFT JOIN competitions c ON c.id = g.competition_id
                  LEFT JOIN seasons cs ON cs.id = c.season_id
                  LEFT JOIN team_seasons hts ON hts.id = g.home_team_season_id
                  LEFT JOIN seasons hs ON hs.id = hts.season_id
                  LEFT JOIN team_seasons ats ON ats.id = g.away_team_season_id
                  LEFT JOIN seasons asn ON asn.id = ats.season_id
                 WHERE g.organization_id = ANY($1::uuid[])
                    OR s.organization_id = ANY($1::uuid[])
                    OR cs.organization_id = ANY($1::uuid[])
                    OR hs.organization_id = ANY($1::uuid[])
                    OR asn.organization_id = ANY($1::uuid[])
              )
          AND (${conditions.join(" OR ")})
        ORDER BY e.game_id ASC, e.seq ASC
        LIMIT $${limitParam}`,
      params,
    );
    return rows.map((row) => ({
      gameId: row.game_id,
      event: row.body,
      redactedFields: row.redacted ?? [],
    }));
  }

  async transaction<T>(
    fn: (store: EventStore, context: StoreTransactionContext) => Promise<T>,
  ): Promise<T> {
    if (this.transactional) {
      return fn(this, { audit: new PostgresAuditStore(this.db) });
    }
    if (!isConnectionSource(this.db)) {
      throw new Error("PostgresEventStore.transaction requires a connection pool");
    }
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const store = new PostgresEventStore(client, true);
      const result = await fn(store, { audit: new PostgresAuditStore(client) });
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async inTransaction<T>(fn: (db: Queryable) => Promise<T>): Promise<T> {
    if (this.transactional) return fn(this.db);
    if (!isConnectionSource(this.db)) {
      throw new Error("PostgresEventStore operation requires a connection pool");
    }
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async ping(): Promise<void> {
    await this.db.query("SELECT 1");
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/**
 * Builds an SQL predicate for one private contract path. SQL is generated only
 * from the contract's `PRIVATE_FIELDS`; the user's text is always a parameter.
 */
function jsonPathCondition(path: string): string {
  const tokens = path.split(".").flatMap((segment) =>
    segment.endsWith("[]") ? [segment.slice(0, -2), "*"] : [segment],
  );
  const star = tokens.indexOf("*");
  if (star < 0) {
    return `(e.body #>> ${literalPath(tokens)}) ILIKE $2 ESCAPE '\\'`;
  }
  const arrayPath = tokens.slice(0, star);
  const itemPath = tokens.slice(star + 1);
  const value = itemPath.length === 0 ? "item #>> '{}'" : `item #>> ${literalPath(itemPath)}`;
  return `EXISTS (
    SELECT 1
      FROM jsonb_array_elements(COALESCE(e.body #> ${literalPath(arrayPath)}, '[]'::jsonb)) AS item
     WHERE (${value}) ILIKE $2 ESCAPE '\\'
  )`;
}

function literalPath(tokens: readonly string[]): string {
  return `'{${tokens.map((token) => token.replace(/'/g, "''")).join(",")}}'`;
}
