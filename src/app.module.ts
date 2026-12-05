import { Module } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import type pg from "pg";
import { AdminController } from "./admin/admin.controller.js";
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
import { HealthController } from "./health.controller.js";
import { DatabaseErrorFilter } from "./filters/database-error.filter.js";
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

@Module({
  controllers: [
    HealthController,
    GamesController,
    ProposalsController,
    StandingsController,
    LeagueController,
    AuthController,
    AdminController,
    SetupController,
    UsersController,
    TransferController,
    PrivacyController,
  ],
  providers: [
    { provide: APP_FILTER, useClass: DatabaseErrorFilter },
    GamesService,
    GameAccessService,
    PrivacyService,
    {
      provide: GAME_STREAM_BUS,
      useFactory: () =>
        createGameStreamBus(
          process.env.REDIS_URL,
          process.env.REQUIRE_REDIS === "1",
        ),
    },
    GameStreamService,
    SseConnectionsService,
    ProposalsService,
    LeagueService,
    StatsService,
    AuthService,
    {
      provide: LOGIN_RATE_LIMITER,
      useFactory: async () => {
        const limiter = createLoginRateLimiter(
          process.env.REDIS_URL,
          process.env.REQUIRE_REDIS === "1",
        );
        await limiter.start();
        return limiter;
      },
    },
    {
      provide: SETUP_RATE_LIMITER,
      useFactory: async () => {
        const limiter = createLoginRateLimiter(
          process.env.REDIS_URL,
          process.env.REQUIRE_REDIS === "1",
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
    MembershipScopeService,
    SetupService,
    UsersService,
    TransferService,
    {
      provide: SETUP_TOKEN_STATE,
      useFactory: (): SetupTokenState => loadSetupTokenState(),
    },
    {
      provide: PG_POOL,
      useFactory: async (): Promise<pg.Pool | null> => {
        const url = process.env.DATABASE_URL;
        if (!url) return null;

        const pool = createPool(url);
        await runMigrations(pool);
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
  ],
})
export class AppModule {}
