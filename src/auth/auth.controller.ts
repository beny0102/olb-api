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
import { CurrentAuth, AuthGuard, LogoutGuard } from "./auth.guard.js";
import type { AuthContext } from "./auth.service.js";
import { AuthService } from "./auth.service.js";
import {
  LOGIN_RATE_LIMITER,
  type LoginRateLimiterContract,
} from "./login-rate-limit.js";

function loginEmail(body: unknown): string {
  if (typeof body !== "object" || body === null || !("email" in body)) return "";
  const email = (body as { email?: unknown }).email;
  return typeof email === "string" ? email : "";
}

@Controller("auth")
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(LOGIN_RATE_LIMITER)
    private readonly limiter: LoginRateLimiterContract,
  ) {}

  @Post("login")
  @HttpCode(200)
  async login(@Body() body: unknown, @Ip() ip: string) {
    const email = loginEmail(body);
    await this.limiter.assertAllowed(ip, email);
    try {
      const result = await this.auth.login(body);
      await this.limiter.recordSuccess(ip, email);
      return result;
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        await this.limiter.recordFailure(ip, email);
        const backoffMs = await this.limiter.accountLockRemainingMs(email);
        if (backoffMs > 0) {
          const account = email.trim().toLowerCase();
          const retryAfterSeconds = Math.max(1, Math.ceil(backoffMs / 1000));
          this.logger.warn(
            `login lockout account=${account} ip=${ip} retryAfterSeconds=${retryAfterSeconds}`,
          );
        }
      }
      throw error;
    }
  }

  @Get("me")
  @UseGuards(AuthGuard)
  me(@CurrentAuth() auth: AuthContext) {
    return { user: auth.user, memberships: auth.memberships };
  }

  @Post("logout")
  @HttpCode(200)
  @UseGuards(LogoutGuard)
  async logout(@CurrentAuth() auth: AuthContext) {
    await this.auth.logout(auth.token);
    return { loggedOut: true };
  }
}
