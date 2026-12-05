import { Inject, Injectable } from "@nestjs/common";
import type pg from "pg";
import { APP_CONFIG, type AppConfig } from "../config/config.js";
import { GameStreamService } from "../games/game-stream.service.js";
import {
  migrationChecksum,
  MIGRATIONS,
  rawMigrationChecksum,
} from "../store/migrations.js";
import { PG_POOL } from "../store/pg.js";
import { EVENT_STORE, type EventStore } from "../store/store.js";

const CHECK_TIMEOUT_MS = 2_000;

export interface ReadinessReport {
  ready: boolean;
  database: boolean;
  migrations: boolean;
  realtime: boolean;
  /** Operator-facing explanation for a 503; empty when ready. */
  reasons: string[];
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
    const reasons: string[] = [];
    const database = await this.databaseReachable();
    if (!database) reasons.push("database unreachable");
    const migrationCheck = database
      ? await this.migrationsApplied()
      : { applied: false, reason: "" };
    if (database && !migrationCheck.applied) reasons.push(migrationCheck.reason);
    const realtime = await this.realtimeHealthy();
    const realtimeRequired = this.config.requireRedis && this.stream.kind === "redis";
    if (realtimeRequired && !realtime) reasons.push("realtime store unreachable");
    return {
      ready: database && migrationCheck.applied && (!realtimeRequired || realtime),
      database,
      migrations: migrationCheck.applied,
      realtime,
      reasons,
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

  private async migrationsApplied(): Promise<{
    applied: boolean;
    reason: string;
  }> {
    // The memory store has no ledger; it is only reachable outside production.
    if (!this.pool) return { applied: true, reason: "" };
    let rows: Array<{ version: string; checksum: string | null }>;
    try {
      const result = await withTimeout(
        this.pool.query<{ version: string; checksum: string | null }>(
          "SELECT version, checksum FROM schema_migrations",
        ),
        "migration check",
      );
      rows = result.rows;
    } catch {
      return {
        applied: false,
        reason: "migration ledger unreadable (run npm run db:migrate)",
      };
    }

    const byVersion = new Map(MIGRATIONS.map((migration) => [migration.version, migration]));
    const unknown = rows
      .map((row) => row.version)
      .filter((version) => !byVersion.has(version));
    if (unknown.length > 0) {
      return {
        applied: false,
        reason:
          `database has migrations this build does not define: ${unknown.join(", ")}; ` +
          "deploy the matching build",
      };
    }

    const applied = new Map(rows.map((row) => [row.version, row.checksum]));
    const missing = MIGRATIONS.map((migration) => migration.version).filter(
      (version) => !applied.has(version),
    );
    if (missing.length > 0) {
      return {
        applied: false,
        reason: `migrations not applied: ${missing.join(", ")} (run npm run db:migrate)`,
      };
    }

    const mismatched = MIGRATIONS.filter((migration) => {
      const ledger = applied.get(migration.version) ?? null;
      return (
        ledger !== migrationChecksum(migration.sql) &&
        ledger !== rawMigrationChecksum(migration.sql)
      );
    }).map((migration) => migration.version);
    if (mismatched.length > 0) {
      return {
        applied: false,
        reason:
          `migration checksum mismatch: ${mismatched.join(", ")}; ` +
          "the ledger does not match this build",
      };
    }
    return { applied: true, reason: "" };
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
