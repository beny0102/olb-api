import type { StoredEvent } from "@olb/contract/domain";
import pg from "pg";
import { uuidv7 } from "../domain/uuid7.js";
import { GameNotFoundError } from "./errors.js";
import type {
  CreateEventRedactionInput,
  CreateGameInput,
  CreateProposalInput,
  EventRedactionRecord,
  EventStore,
  GameRecord,
  ProposalPayload,
  ProposalRecord,
  ProposalStatus,
} from "./store.js";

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

  constructor(private readonly pool: pg.Pool) {}

  async createGame(input: CreateGameInput): Promise<GameRecord> {
    const { rows } = await this.pool.query<GameRow>(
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
    const { rows } = await this.pool.query<GameRow>(
      `SELECT id, home_team, away_team, scheduled_start, venue, created_at, seq, organization_id
         FROM games WHERE id = $1`,
      [id],
    );
    const row = rows[0];
    return row ? toRecord(row) : null;
  }

  async claimGame(id: string, organizationId: string): Promise<GameRecord | null> {
    const { rows } = await this.pool.query<GameRow>(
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
    const { rows } = await this.pool.query<GameRow>(
      `SELECT id, home_team, away_team, scheduled_start, venue, created_at, seq, organization_id
         FROM games ORDER BY created_at DESC, id DESC
         LIMIT $1 OFFSET $2`,
      [limit, offset],
    );
    return rows.map(toRecord);
  }

  async listAllGames(): Promise<GameRecord[]> {
    const { rows } = await this.pool.query<GameRow>(
      `SELECT id, home_team, away_team, scheduled_start, venue, created_at, seq, organization_id
         FROM games ORDER BY created_at DESC, id DESC`,
    );
    return rows.map(toRecord);
  }

  async listGamesByOrganizations(
    organizationIds: readonly string[],
  ): Promise<GameRecord[]> {
    if (organizationIds.length === 0) return [];
    const { rows } = await this.pool.query<GameRow>(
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
    const { rows } = await this.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM games`,
    );
    return rows[0]?.count ?? 0;
  }

  async deleteGame(id: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(`DELETE FROM games WHERE id = $1`, [id]);
    return (rowCount ?? 0) > 0;
  }

  async append(
    gameId: string,
    build: (seq: number, events: readonly StoredEvent[]) => StoredEvent,
  ): Promise<StoredEvent> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<{ seq: number }>(
        `SELECT seq FROM games WHERE id = $1 FOR UPDATE`,
        [gameId],
      );
      const row = rows[0];
      if (!row) throw new GameNotFoundError(gameId);

      const seq = row.seq + 1;
      // Read the applied suffix inside the row lock: validation must see the
      // same log this append will extend, even when another replica writes.
      const { rows: eventRows } = await client.query<{ body: StoredEvent }>(
        `SELECT body FROM events WHERE game_id = $1 ORDER BY seq ASC`,
        [gameId],
      );
      const event = build(
        seq,
        eventRows.map((eventRow) => eventRow.body),
      );

      await client.query(`INSERT INTO events (game_id, seq, body) VALUES ($1, $2, $3)`, [
        gameId,
        seq,
        event,
      ]);
      await client.query(`UPDATE games SET seq = $2 WHERE id = $1`, [gameId, seq]);
      await client.query("COMMIT");
      return event;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async listEvents(
    gameId: string,
    fromSeq: number,
    limit?: number,
  ): Promise<StoredEvent[]> {
    const { rows } = await this.pool.query<{ body: StoredEvent }>(
      `SELECT body FROM events WHERE game_id = $1 AND seq >= $2 ORDER BY seq ASC
         LIMIT $3`,
      [gameId, fromSeq, limit ?? null],
    );
    return rows.map((row) => row.body);
  }

  async countEvents(gameId: string, fromSeq = 0): Promise<number> {
    const { rows } = await this.pool.query<{ count: number }>(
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

    const { rows } = await this.pool.query<{ game_id: string; body: StoredEvent }>(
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
    const { rows } = await this.pool.query<{ body: StoredEvent }>(
      `SELECT body FROM events WHERE body->>'id' = $1 LIMIT 1`,
      [id],
    );
    return rows[0]?.body ?? null;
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
    const { rows } = await this.pool.query<ProposalRow>(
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

    const { rows } = await this.pool.query<ProposalRow>(query, params);
    return rows.map(toProposal);
  }

  async getProposal(id: string): Promise<ProposalRecord | null> {
    const { rows } = await this.pool.query<ProposalRow>(
      `SELECT id, game_id, created_at, author, status, payload
         FROM proposals WHERE id = $1 LIMIT 1`,
      [id],
    );
    return rows[0] ? toProposal(rows[0]) : null;
  }

  async resolveProposal(id: string, status: ProposalStatus): Promise<ProposalRecord | null> {
    const { rows } = await this.pool.query<ProposalRow>(
      `UPDATE proposals SET status = $2 WHERE id = $1 AND status = 'open'
       RETURNING id, game_id, created_at, author, status, payload`,
      [id, status],
    );
    return rows[0] ? toProposal(rows[0]) : null;
  }

  async listRedactions(gameId: string): Promise<EventRedactionRecord[]> {
    const { rows } = await this.pool.query<RedactionRow>(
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
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const created: EventRedactionRecord[] = [];
      for (const input of inputs) {
        const { rows } = await client.query<RedactionRow>(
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
      await client.query("COMMIT");
      return created;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }
}
