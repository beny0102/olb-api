import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnApplicationBootstrap,
} from "@nestjs/common";
import { APP_CONFIG, type AppConfig } from "../config/config.js";
import { SEED_AUTH_EMAILS } from "./auth-seed.js";
import { AUTH_STORE, type AuthStore } from "./auth.store.js";
import { verifyPassword } from "./passwords.js";

/**
 * Detection-only list of the passwords that old demo seeds used. It is never
 * consulted when creating users; it exists so an upgraded database cannot keep
 * publicly known credentials without an explicit operator decision.
 */
const KNOWN_DEMO_PASSWORDS: ReadonlyArray<{ email: string; password: string }> = [
  { email: SEED_AUTH_EMAILS[0], password: "olb-demo-admin" },
  { email: SEED_AUTH_EMAILS[1], password: "olb-demo-norte" },
  { email: SEED_AUTH_EMAILS[2], password: "olb-demo-tiburones" },
  { email: SEED_AUTH_EMAILS[3], password: "olb-demo-verificador" },
];

export type DemoPasswordDecision = "ok" | "warn" | "refuse";

export async function findKnownDemoPasswordAccounts(
  store: AuthStore,
): Promise<string[]> {
  const matches = await Promise.all(
    KNOWN_DEMO_PASSWORDS.map(async (credential) => {
      const user = await store.getUserByEmail(credential.email);
      return user && (await verifyPassword(credential.password, user.passwordHash))
        ? user.id
        : null;
    }),
  );
  return matches.filter((userId): userId is string => userId !== null);
}

export function demoPasswordStartupDecision(
  accounts: readonly string[],
  env: NodeJS.ProcessEnv,
): DemoPasswordDecision {
  if (accounts.length === 0) return "ok";
  if (env.NODE_ENV === "production" && env.ALLOW_KNOWN_DEMO_PASSWORDS !== "1") {
    return "refuse";
  }
  return "warn";
}

@Injectable()
export class DemoPasswordAuditService implements OnApplicationBootstrap {
  private readonly logger = new Logger(DemoPasswordAuditService.name);

  constructor(
    @Inject(AUTH_STORE) private readonly store: AuthStore,
    @Optional() @Inject(APP_CONFIG) private readonly config: AppConfig | null = null,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (this.config === null) {
      await this.audit();
      return;
    }
    if (this.config.nodeEnv === "test") return;

    const accounts = await findKnownDemoPasswordAccounts(this.store);
    if (accounts.length === 0) return;
    this.report(
      accounts,
      this.config.isProduction && !this.config.allowKnownDemoPasswords
        ? "refuse"
        : "warn",
    );
  }

  /** Env-based entry point kept for unit tests and CLI-style callers. */
  async audit(env: NodeJS.ProcessEnv = process.env): Promise<void> {
    if (env.NODE_ENV === "test") return;
    // Vitest does not set NODE_ENV; skip the boot warning in its app fixtures
    // unless a test explicitly supplies a production or development mode.
    if (env.VITEST && env.NODE_ENV === undefined) return;

    const accounts = await findKnownDemoPasswordAccounts(this.store);
    const decision = demoPasswordStartupDecision(accounts, env);
    if (decision === "ok") return;
    this.report(accounts, decision);
  }

  private report(
    accounts: readonly string[],
    decision: Exclude<DemoPasswordDecision, "ok">,
  ): void {
    const message =
      `known demo passwords are active for ${accounts.length} account(s); ` +
      "change them before serving this database";
    if (decision === "refuse") {
      throw new Error(
        `${message}. Set ALLOW_KNOWN_DEMO_PASSWORDS=1 only to acknowledge the risk temporarily`,
      );
    }
    this.logger.warn({
      event: "demo_password_audit",
      accounts: accounts.length,
      userIds: accounts,
    });
  }
}
