import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const backups: string[] = [];

afterEach(() => {
  for (const dir of backups.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "olb-backup-test-"));
  backups.push(dir);
  return dir;
}

describe("deploy security configuration", () => {
  it("does not seed unless SEED=1 and requires password variables", () => {
    const up = readFileSync(join(ROOT, "deploy/up.sh"), "utf8");
    expect(up).toContain("SEED=${SEED:-0}");
    for (const name of [
      "SEED_ADMIN_PASSWORD",
      "SEED_NORTE_PASSWORD",
      "SEED_TIBURONES_PASSWORD",
      "SEED_VERIFIER_PASSWORD",
    ]) {
      expect(up).toContain(name);
    }
  });

  it("requires a real SETUP_TOKEN in the scaled compose file and example", () => {
    const compose = readFileSync(
      join(ROOT, "deploy/docker-compose.scaled.yml"),
      "utf8",
    );
    expect(compose).toContain("SETUP_TOKEN: ${SETUP_TOKEN:?");
    expect(compose).not.toContain("olb-scaled-setup-token-change-me");

    const example = readFileSync(
      join(ROOT, "deploy/.env.scaled.example"),
      "utf8",
    );
    expect(example).toContain("SETUP_TOKEN=\n");
    expect(example).not.toContain("olb-scaled-setup-token-change-me");
  });

  it("keeps backup files and directories private", () => {
    const backup = readFileSync(join(ROOT, "deploy/backup.sh"), "utf8");
    expect(backup).toContain("umask 077");
    expect(backup).toContain('chmod 700 "$BACKUP_DIR"');
    expect(backup).toContain('chmod 600 "$file"');
  });
});

describe("backup retention", () => {
  it("prints what --dry-run would delete and removes nothing", () => {
    const dir = tempDir();
    const old = join(dir, "olb-20200101-000000.dump");
    const oldEncrypted = join(dir, "olb-20200102-000000.dump.age");
    const fresh = join(dir, "olb-20990101-000000.dump");
    for (const file of [old, oldEncrypted, fresh]) writeFileSync(file, "dump");
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(old, oldDate, oldDate);
    utimesSync(oldEncrypted, oldDate, oldDate);

    const output = execFileSync("bash", [join(ROOT, "deploy/backup.sh"), "--dry-run"], {
      env: { ...process.env, BACKUP_DIR: dir, RETENTION_DAYS: "7" },
      encoding: "utf8",
    });

    expect(output).toContain(`would delete: ${old}`);
    expect(output).toContain(`would delete: ${oldEncrypted}`);
    expect(output).not.toContain(`would delete: ${fresh}`);
    expect(output).toContain("no backup written");
    expect(statSync(old).size).toBe(4);
    expect(statSync(oldEncrypted).size).toBe(4);
  });

  it("refuses an encrypted restore without an age identity", () => {
    const dir = tempDir();
    const file = join(dir, "olb-20200101-000000.dump.age");
    writeFileSync(file, "encrypted");

    const result = spawnSync(
      "bash",
      [join(ROOT, "deploy/restore.sh"), file, "--db", "olb_restore_test"],
      {
        env: { ...process.env, BACKUP_AGE_IDENTITY: "" },
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("BACKUP_AGE_IDENTITY is required");
  });
});
