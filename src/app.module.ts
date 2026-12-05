import { APP_INTERCEPTOR } from "@nestjs/core";
import { Logger, Module } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import type pg from "pg";
import { AdminController } from "./admin/admin.controller.js";
import { AuditController } from "./audit/audit.controller.js";
import { AuditLog } from "./audit/audit-log.service.js";
import { AUDIT_STORE, MemoryAuditStore, PostgresAuditStore, type AuditLogStore } from "./audit/audit.store.js";
import { AdminService } from "./admin/admin.service.js";
import { CatalogAccessService } from "./admin/catalog-access.service.js";
import { AuthController } from "./auth/auth.controller.js";
import { AuthGuard, LogoutGuard } from "./auth/auth.guard.js";
import {
  createLoginRateLimiter,
  LOGIN_RATE_LIMITER,
} from "./auth/login-rate-limit.js";
import { AuthService } from "./auth/auth.service.js";
import { DemoPasswordAuditService } from "./auth/demo-password-audit.js";
import { AUTH_STORE, type AuthStore } from "./auth/auth.store.js";
import { MemoryAuthStore } from "./auth/memory-auth.store.js";
import { PostgresAuthStore } from "./auth/postgres-auth.store.js";
import { ScopesService } from "./auth/scopes.js";
import { APP_CONFIG, getConfig, type AppConfig } from "./config/config.js";
import { HealthController } from "./health.controller.js";
import { ApiExceptionFilter } from "./filters/api-exception.filter.js";
import { ReadinessService } from "./health/readiness.service.js";
import { GameAccessService } from "./games/game-access.service.js";
import { GamesController } from "./games/games.controller.js";
import { GamesService } from "./games/games.service.js";
import { createGameStreamBus, GAME_STREAM_BUS } from "./games/game-stream.bus.js";
import { GameStreamService } from "./games/game-stream.service.js";
import { SseConnectionsService } from "./games/sse-connections.service.js";
import { ProposalsController } from "./games/proposals.controller.js";
import { ProposalsService } from "./games/proposals.service.js";
import { StandingsController } from "./games/standings.controller.js";
import { LeagueController } from "./league/league.controller.js";
import { LeagueService } from "./league/league.service.js";
import { StatsService } from "./league/stats.service.js";
import { LEAGUE_STORE, type LeagueStore } from "./store/league.store.js";
import { MemoryLeagueStore } from "./store/memory-league.store.js";
import { MemoryEventStore } from "./store/memory.store.js";
import { runMigrations } from "./store/migrations.js";
import { createPool, PG_POOL } from "./store/pg.js";
import { PostgresLeagueStore } from "./store/postgres-league.store.js";
import { PostgresEventStore } from "./store/postgres.store.js";
import { EVENT_STORE, type EventStore } from "./store/store.js";
import { MembershipScopeService } from "./memberships/membership-scope.service.js";
import { PrivacyController } from "./privacy/privacy.controller.js";
import { PrivacyService } from "./privacy/privacy.service.js";
import { SetupController } from "./setup/setup.controller.js";
import {
  SETUP_RATE_LIMITER,
  SetupService,
} from "./setup/setup.service.js";
import {
  loadSetupTokenState,
  SETUP_TOKEN_STATE,
  type SetupTokenState,
} from "./setup/setup-token.js";
import { UsersController } from "./users/users.controller.js";
import { UsersService } from "./users/users.service.js";
import { TransferController } from "./transfer/transfer.controller.js";
import { TransferService } from "./transfer/transfer.service.js";
import { MetricsController } from "./observability/metrics.controller.js";
import { MetricsService } from "./observability/metrics.service.js";
import { RequestLoggingInterceptor } from "./observability/request-logging.interceptor.js";

@Module({
  controllers: [
    HealthController,
    GamesController,
    ProposalsController,
    StandingsController,
    LeagueController,
    AuthController,
    AdminController,
    AuditController,
    SetupController,
    UsersController,
    TransferController,
    PrivacyController,
    MetricsController,
  ],
  providers: [
    {
      provide: APP_CONFIG,
      useFactory: (): AppConfig => getConfig(),
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: RequestLoggingInterceptor,
    },
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
    MetricsService,
    GamesService,
    ReadinessService,
    GameAccessService,
    PrivacyService,
    {
      provide: GAME_STREAM_BUS,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        createGameStreamBus(config.redisUrl ?? undefined, config.requireRedis),
    },
    GameStreamService,
    SseConnectionsService,
    ProposalsService,
    LeagueService,
    StatsService,
    AuthService,
    {
      provide: LOGIN_RATE_LIMITER,
      inject: [APP_CONFIG],
      useFactory: async (config: AppConfig) => {
        const limiter = createLoginRateLimiter(
          config.redisUrl ?? undefined,
          config.requireRedis,
        );
        await limiter.start();
        return limiter;
      },
    },
    {
      provide: SETUP_RATE_LIMITER,
      inject: [APP_CONFIG],
      useFactory: async (config: AppConfig) => {
        const limiter = createLoginRateLimiter(
          config.redisUrl ?? undefined,
          config.requireRedis,
          {
            windowMs: 60_000,
            maxPerIdentity: 5,
            maxPerIp: 5,
            // Every setup attempt uses the same synthetic account, so the
            // account bucket would otherwise cap the whole deployment.
            maxPerAccount: 1_000_000,
            redisPrefix: "olb:setup",
          },
        );
        await limiter.start();
        return limiter;
      },
    },
    AuthGuard,
    LogoutGuard,
    DemoPasswordAuditService,
    ScopesService,
    CatalogAccessService,
    AdminService,
    AuditLog,
    MembershipScopeService,
    SetupService,
    UsersService,
    TransferService,
    {
      provide: SETUP_TOKEN_STATE,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): SetupTokenState =>
        loadSetupTokenState({
          NODE_ENV: config.nodeEnv,
          SETUP_TOKEN: config.setupToken ?? undefined,
          SETUP_TOKEN_FILE: config.setupTokenFile ?? undefined,
        }),
    },
    {
      provide: PG_POOL,
      inject: [APP_CONFIG],
      useFactory: async (config: AppConfig): Promise<pg.Pool | null> => {
        const url = config.databaseUrl;
        if (!url) return null;

        const ssl = config.pgSsl
          ? {
              rejectUnauthorized: config.pgSslRejectUnauthorized,
              ...(config.pgSslCa ? { ca: config.pgSslCa } : {}),
            }
          : undefined;
        const pool = createPool(url, ssl, {
          connectionTimeoutMillis: config.pgConnectionTimeoutMs,
        });
        if (config.migrateOnStart) {
          await runMigrations(pool);
        } else {
          Logger.log(
            "MIGRATE_ON_START=false: this process will not run migrations or any DDL; " +
              "the operator is expected to apply them with npm run db:migrate before it is ready",
            "bootstrap",
          );
        }
        return pool;
      },
    },
    {
      provide: EVENT_STORE,
      inject: [PG_POOL],
      useFactory: (pool: pg.Pool | null): EventStore =>
        pool ? new PostgresEventStore(pool) : new MemoryEventStore(),
    },
    {
      provide: LEAGUE_STORE,
      inject: [PG_POOL],
      useFactory: (pool: pg.Pool | null): LeagueStore =>
        pool ? new PostgresLeagueStore(pool) : new MemoryLeagueStore(),
    },
    {
      provide: AUTH_STORE,
      inject: [PG_POOL],
      useFactory: (pool: pg.Pool | null): AuthStore =>
        pool ? new PostgresAuthStore(pool) : new MemoryAuthStore(),
    },
    {
      provide: AUDIT_STORE,
      inject: [PG_POOL],
      useFactory: (pool: pg.Pool | null): AuditLogStore =>
        pool ? new PostgresAuditStore(pool) : new MemoryAuditStore(),
    },
  ],
})
export class AppModule {}
