import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/config.js";
import { normalizeClientIp } from "../src/games/client-ip.js";
import {
  SsePerIpLimitException,
  SseConnectionsService,
} from "../src/games/sse-connections.service.js";

describe("normalizeClientIp", () => {
  it("keeps IPv4 addresses", () => {
    expect(normalizeClientIp("192.0.2.10")).toBe("192.0.2.10");
  });

  it("folds IPv4-mapped IPv6 to IPv4", () => {
    expect(normalizeClientIp("::ffff:192.0.2.10")).toBe("192.0.2.10");
    expect(normalizeClientIp("0:0:0:0:0:ffff:c000:20a")).toBe("192.0.2.10");
  });

  it("reduces IPv6 to its /64 prefix", () => {
    expect(normalizeClientIp("2001:db8:1:2:aaaa::1")).toBe(
      "2001:db8:1:2::/64",
    );
    expect(normalizeClientIp("2001:db8:1:2:bbbb:cccc:dddd:eeee")).toBe(
      "2001:db8:1:2::/64",
    );
    expect(normalizeClientIp("2001:db8:0:0:1:2:3:4")).toBe(
      "2001:db8:0:0::/64",
    );
  });

  it("ignores zone identifiers and brackets", () => {
    expect(normalizeClientIp("[fe80::1%eth0]")).toBe("fe80:0:0:0::/64");
    expect(normalizeClientIp("::1")).toBe("0:0:0:0::/64");
  });

  it("uses a single bucket for an unknown address", () => {
    expect(normalizeClientIp(undefined)).toBe("unknown");
    expect(normalizeClientIp("not-an-ip")).toBe("unknown");
  });
});

describe("SseConnectionsService per-IP budget", () => {
  function service(): SseConnectionsService {
    const config = loadConfig({
      SSE_MAX_CONNECTIONS: "10",
      SSE_MAX_PER_IP: "1",
    });
    return new SseConnectionsService(config);
  }

  it("charges every address of an IPv6 /64 to the same bucket", () => {
    const connections = service();
    const release = connections.acquire("2001:db8:1:2:aaaa::1");

    expect(() => connections.acquire("2001:db8:1:2:bbbb::2")).toThrow(
      SsePerIpLimitException,
    );
    release();
    expect(() => connections.acquire("2001:db8:1:2:bbbb::2")).not.toThrow();
  });

  it("treats IPv4 and its mapped IPv6 form as one address", () => {
    const connections = service();
    connections.acquire("192.0.2.10");

    expect(() => connections.acquire("::ffff:192.0.2.10")).toThrow(
      SsePerIpLimitException,
    );
  });

  it("allows another /64", () => {
    const connections = service();
    connections.acquire("2001:db8:1:2::1");

    expect(() => connections.acquire("2001:db8:1:3::1")).not.toThrow();
  });
});
