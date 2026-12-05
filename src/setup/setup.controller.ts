import { Body, Controller, Get, Inject, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { normalizeClientIp } from "../games/client-ip.js";
import { SetupService } from "./setup.service.js";

export function clientIp(request: Request): string {
  // Do not trust X-Forwarded-For here: the API is normally exposed directly,
  // and a spoofable header would let a caller bypass the attempt limit. The
  // same normalization as SSE folds IPv4-mapped addresses and collapses
  // IPv6 to its /64, so one subscriber cannot rotate its last 64 bits.
  return normalizeClientIp(request.ip ?? request.socket.remoteAddress);
}

@Controller("setup")
export class SetupController {
  constructor(@Inject(SetupService) private readonly setup: SetupService) {}

  @Get("status")
  status() {
    return this.setup.status();
  }

  @Post()
  create(@Body() body: unknown, @Req() request: Request) {
    return this.setup.setup(body, clientIp(request));
  }
}
