/**
 * Development runner: one TypeScript watch builds dist/ and one Node watch
 * restarts the server when a build lands. No extra dependency is needed.
 *
 * The initial build runs first so the server never starts against a missing
 * dist/main.js; afterwards both watchers stay attached to the terminal.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
const entry = join(root, "dist", "main.js");

if (!existsSync(tsc)) {
  console.error("typescript is not installed; run npm install first");
  process.exit(1);
}

const initial = spawnSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], {
  stdio: "inherit",
});
if (initial.status !== 0) {
  console.error("initial build failed; fix the errors and run npm run dev again");
  process.exit(initial.status ?? 1);
}

const compiler = spawn(
  process.execPath,
  [tsc, "-p", "tsconfig.build.json", "--watch", "--preserveWatchOutput"],
  { stdio: "inherit" },
);
const server = spawn(process.execPath, ["--watch", entry], { stdio: "inherit" });

let stopping = false;

function stop(signal) {
  if (stopping) return;
  stopping = true;
  compiler.kill(signal);
  server.kill(signal);
}

process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));

compiler.on("exit", (code) => {
  if (!stopping && code !== 0) {
    console.error(`tsc --watch exited with code ${code}`);
    stop("SIGTERM");
    process.exitCode = code ?? 1;
  }
});

server.on("exit", (code) => {
  if (!stopping) {
    stop("SIGTERM");
    process.exitCode = code ?? 0;
  }
});
