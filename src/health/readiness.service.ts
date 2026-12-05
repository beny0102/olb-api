import { Inject, Injectable } from "@nestjs/common";
import type pg from "pg";
import { APP_CONFIG, type AppConfig } from "../config/config.js";
import { GameStreamService } from "../games/game-stream.service.js";
import { MIGRATIONS } from "../store/migrations.js";
import { PG_POOL } from "../store/pg.js";
import { EVENT_STORE, type EventStore } from "../store/store.js";

const CHECK_TIMEOUT_MS = 2_000;

export interface ReadinessReport {
  ready: boolean;
  database: boolean;
  migrations: boolean;
  realtime: boolean;
}

function withTimeout<T>(operation: Promise<T>, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${CHECK_TIMEOUT_MS}ms`)),
      CHECK_TIMEOUT_MS,
    );
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Readiness is stricter than liveness: the process must have finished its
 * migrations and reach Postgres. Realtime is reported separately; a missing
 * Redis degrades live streams but not the event log, so it only fails
 * readiness when REQUIRE_REDIS explicitly makes Redis a dependency.
 */
@Injectable()
export class ReadinessService {
  constructor(
    @Inject(EVENT_STORE) private readonly store: EventStore,
    @Inject(GameStreamService) private readonly stream: GameStreamService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PG_POOL) private readonly pool: pg.Pool | null,
  ) {}

  async check(): Promise<ReadinessReport> {
    const database = await this.databaseReachable();
    const migrations = database ? await this.migrationsApplied() : false;
    const realtime = await this.realtimeHealthy();
    const realtimeRequired = this.config.requireRedis && this.stream.kind === "redis";
    return {
      ready: database && migrations && (!realtimeRequired || realtime),
      database,
      migrations,
      realtime,
    };
  }

  private async databaseReachable(): Promise<boolean> {
    try {
      await withTimeout(this.store.ping(), "database ping");
      return true;
    } catch {
      return false;
    }
  }

  private async migrationsApplied(): Promise<boolean> {
    // The memory store has no ledger; it is only reachable outside production.
    if (!this.pool) return true;
    try {
      const { rows } = await withTimeout(
        this.pool.query<{ version: string }>(
          "SELECT version FROM schema_migrations",
        ),
        "migration check",
      );
      const applied = new Set(rows.map((row) => row.version));
      return MIGRATIONS.every((migration) => applied.has(migration.version));
    } catch {
      return false;
    }
  }

  private async realtimeHealthy(): Promise<boolean> {
    if (this.stream.kind !== "redis" && !this.config.redisUrl) return true;
    try {
      return await withTimeout(this.stream.health(), "realtime health check");
    } catch {
      return false;
    }
  }
}
