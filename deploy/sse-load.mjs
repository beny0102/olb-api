#!/usr/bin/env node
/**
 * SSE load probe for one live game.
 *
 * It opens N EventSource-equivalent streams against one API base URL, appends
 * note events through the authenticated API, and waits until every client sees
 * the final `lastSeq`. Run it against one replica or through the gateway.
 *
 * Required:
 *   GAME_ID   live game UUID
 * Optional:
 *   BASE_URLS comma-separated replicas or one gateway, default http://127.0.0.1:3601
 *   EMAIL     default admin@liga-metropolitana.olb
 *   PASSWORD  required; the seeded admin password
 *   CONNECTIONS default 50
 *   EVENTS      default 10
 *   TIMEOUT_MS  default 30000
 *   HOLD_MS     idle hold after the appends, default 0 (heartbeat soak)
 */
const BASE_URLS = (process.env.BASE_URLS ?? process.env.BASE_URL ?? "http://127.0.0.1:3601")
  .split(",")
  .map((value) => value.trim().replace(/\/$/, ""))
  .filter(Boolean);
const GAME_ID = process.env.GAME_ID;
const EMAIL = process.env.EMAIL ?? "admin@liga-metropolitana.olb";
const PASSWORD = process.env.PASSWORD;
const CONNECTIONS = positiveInt("CONNECTIONS", 50);
const EVENTS = positiveInt("EVENTS", 10);
const TIMEOUT_MS = positiveInt("TIMEOUT_MS", 30_000);
const HOLD_MS = nonNegativeInt("HOLD_MS", 0);

if (!GAME_ID) {
  console.error("GAME_ID is required");
  process.exit(2);
}
if (!PASSWORD) {
  console.error("PASSWORD is required");
  process.exit(2);
}

function positiveInt(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value <= 0) {
    console.error(`${name} must be a positive integer`);
    process.exit(2);
  }
  return value;
}

function nonNegativeInt(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 0) {
    console.error(`${name} must be a non-negative integer`);
    process.exit(2);
  }
  return value;
}

function now() {
  return performance.now();
}

function percentile(values, fraction) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1);
  return Math.round(sorted[index] * 100) / 100;
}

async function json(path, options = {}, baseUrl = BASE_URLS[0]) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!response.ok) {
    throw new Error(`${options.method ?? "GET"} ${path} -> ${response.status}: ${text.slice(0, 300)}`);
  }
  return body;
}

async function login() {
  const result = await json("/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  if (typeof result?.token !== "string") throw new Error("login did not return a token");
  return result.token;
}

function openStream(client) {
  const controller = new AbortController();
  client.controller = controller;
  client.startedAt = now();

  void (async () => {
    const response = await fetch(`${client.baseUrl}/games/${GAME_ID}/stream`, {
      headers: { accept: "text/event-stream" },
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      throw new Error(`stream closed with HTTP ${response.status}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data) client.onFrame(JSON.parse(data));
        boundary = buffer.indexOf("\n\n");
      }
    }
  })().catch((error) => {
    if (!controller.signal.aborted) client.fail(error);
  });
}

function newClient(index) {
  const client = {
    index,
    baseUrl: BASE_URLS[index % BASE_URLS.length],
    controller: null,
    startedAt: 0,
    snapshotAt: null,
    lastSeq: -1,
    frames: 0,
    heartbeats: 0,
    pending: new Map(),
    latencies: new Map(),
    error: null,
    onFrame(message) {
      client.frames += 1;
      if (message?.type === "heartbeat") {
        client.heartbeats += 1;
        return;
      }
      if (message?.type === "snapshot") {
        client.snapshotAt = now();
        client.lastSeq = Math.max(client.lastSeq, Number(message.lastSeq ?? 0));
        return;
      }
      const seq = Number(message?.lastSeq);
      if (Number.isFinite(seq)) {
        if (client.pending.has(seq)) {
          client.latencies.set(seq, now() - client.pending.get(seq));
          client.pending.delete(seq);
        }
        client.lastSeq = Math.max(client.lastSeq, seq);
      }
    },
    fail(error) {
      client.error = error instanceof Error ? error.message : String(error);
    },
  };
  openStream(client);
  return client;
}

async function waitFor(predicate, label) {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function main() {
  const token = await login();
  let state = await json(`/games/${GAME_ID}/state`);
  if (state.status === "scheduled") {
    await json(`/games/${GAME_ID}/start`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: "{}",
    });
    state = await json(`/games/${GAME_ID}/state`);
  }
  if (state.status !== "live") {
    throw new Error(`game ${GAME_ID} is ${state.status}; the load probe needs a live game`);
  }

  const before = await json("/health");
  const clients = Array.from({ length: CONNECTIONS }, (_, index) => newClient(index));
  await waitFor(
    () => clients.every((client) => client.snapshotAt !== null || client.error),
    "all snapshots",
  );
  const failedEarly = clients.filter((client) => client.error);
  if (failedEarly.length > 0) {
    throw new Error(`${failedEarly.length} streams failed before the snapshot: ${failedEarly[0].error}`);
  }

  const baseline = Math.max(...clients.map((client) => client.lastSeq));
  const appendStartedAt = now();
  const perEvent = [];

  for (let index = 1; index <= EVENTS; index += 1) {
    const expected = baseline + index;
    const sentAt = now();
    for (const client of clients) client.pending.set(expected, sentAt);
    await json(`/games/${GAME_ID}/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({
        type: "note",
        source: "human",
        actor: { kind: "user", id: "0192f3ff-0000-7000-8000-0000000000aa" },
        payload: { text: `sse load ${index}` },
      }),
    }, BASE_URLS[(index - 1) % BASE_URLS.length]);

    await waitFor(
      () => clients.every((client) => client.lastSeq >= expected || client.error),
      `event ${expected}`,
    );
    const failed = clients.filter((client) => client.error);
    if (failed.length > 0) throw new Error(`${failed.length} streams failed: ${failed[0].error}`);

    perEvent.push(
      Math.max(...clients.map((client) => client.latencies.get(expected) ?? Number.POSITIVE_INFINITY)),
    );
  }

  if (HOLD_MS > 0) {
    await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
  }

  const after = await json("/health");
  const elapsedMs = now() - appendStartedAt;
  const latencies = clients.flatMap((client) => [...client.latencies.values()]).filter(Number.isFinite);
  const report = {
    baseUrls: BASE_URLS,
    gameId: GAME_ID,
    connections: CONNECTIONS,
    events: EVENTS,
    holdMs: HOLD_MS,
    baselineSeq: baseline,
    finalSeq: Math.max(...clients.map((client) => client.lastSeq)),
    frames: clients.reduce((sum, client) => sum + client.frames, 0),
    heartbeats: clients.reduce((sum, client) => sum + client.heartbeats, 0),
    elapsedMs: Math.round(elapsedMs),
    eventsPerSecond: Math.round((EVENTS / elapsedMs) * 1000 * 100) / 100,
    latencyMs: {
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
      max: latencies.length > 0 ? Math.round(Math.max(...latencies)) : null,
    },
    perEventMaxMs: perEvent.map((value) => Math.round(value)),
    sse: { before: before.realtime?.sse, after: after.realtime?.sse },
    errors: 0,
  };

  console.log(JSON.stringify(report, null, 2));

  for (const client of clients) client.controller.abort();
  if (report.finalSeq !== baseline + EVENTS) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
