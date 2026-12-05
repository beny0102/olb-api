import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Ip,
  Logger,
  Post,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { createHmac, randomBytes } from "node:crypto";
import { CurrentAuth, AuthGuard, LogoutGuard } from "./auth.guard.js";
import { normalizeEmail, type AuthContext } from "./auth.service.js";
import { AuthService } from "./auth.service.js";
import { normalizeClientIp } from "../games/client-ip.js";
import { GameAccessService } from "../games/game-access.service.js";
import {
  LOGIN_RATE_LIMITER,
  type LoginRateLimiterContract,
} from "./login-rate-limit.js";

/** Process-local key: a restart changes the pseudonym, never the raw email. */
const LOG_ACCOUNT_KEY = randomBytes(32);

function loginEmail(body: unknown): string {
  if (typeof body !== "object" || body === null || !("email" in body)) return "";
  const email = (body as { email?: unknown }).email;
  return typeof email === "string" ? email : "";
}

function accountKey(email: string): string {
  return createHmac("sha256", LOG_ACCOUNT_KEY)
    .update(normalizeEmail(email))
    .digest("hex")
    .slice(0, 12);
}

/** Logs at most a network prefix, never the full client address. */
function logIpPrefix(ip: string): string {
  if (ip === "unknown" || ip.endsWith("::/64")) return ip;
  const ipv4 = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/.exec(ip);
  return ipv4 ? `${ipv4[1]}.0/24` : "unknown";
}

@Controller("auth")
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(LOGIN_RATE_LIMITER)
    private readonly limiter: LoginRateLimiterContract,
    @Inject(GameAccessService) private readonly access: GameAccessService,
  ) {}

  @Post("login")
  @HttpCode(200)
  async login(@Body() body: unknown, @Ip() ip: string) {
    const email = loginEmail(body);
    const clientIp = normalizeClientIp(ip);
    await this.limiter.assertAllowed(clientIp, email);
    try {
      const result = await this.auth.login(body);
      await this.limiter.recordSuccess(clientIp, email);
      return result;
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        await this.limiter.recordFailure(clientIp, email);
        const backoffMs = await this.limiter.accountLockRemainingMs(email);
        if (backoffMs > 0) {
          const userId = await this.auth
            .userIdForEmail(email)
            .catch(() => null);
          const retryAfterSeconds = Math.max(1, Math.ceil(backoffMs / 1000));
          this.logger.warn({
            event: "login_lockout",
            userId,
            accountKey: userId === null ? accountKey(email) : undefined,
            ipPrefix: logIpPrefix(clientIp),
            retryAfterSeconds,
          });
        }
      }
      throw error;
    }
  }

  @Get("me")
  @UseGuards(AuthGuard)
  async me(@CurrentAuth() auth: AuthContext) {
    return {
      user: auth.user,
      memberships: auth.memberships,
      scoringOrganizations: await this.access.scoringOrganizations(auth),
      expiresAt: auth.expiresAt,
    };
  }

  @Post("logout")
  @HttpCode(200)
  @UseGuards(LogoutGuard)
  async logout(@CurrentAuth() auth: AuthContext) {
    await this.auth.logout(auth.token);
    return { loggedOut: true };
  }
}
