import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const KEY_LENGTH = 64;
const SALT_BYTES = 16;

/**
 * Current scrypt parameters. N=2^17, r=8, p=1 is the OWASP recommendation for
 * interactive logins; a single hash costs roughly 0.3 s on the deployment
 * class of machine and never runs on the event loop.
 */
export const PASSWORD_SCRYPT = {
  N: 131_072,
  r: 8,
  p: 1,
  keyLength: KEY_LENGTH,
  maxmem: 320 * 1024 * 1024,
} as const;

const PARAMETERIZED =
  /^scrypt\$N=(\d+),r=(\d+),p=(\d+)\$((?:[0-9a-f]{2}){8,64})\$((?:[0-9a-f]{2}){64})$/i;
const LEGACY = /^scrypt\$((?:[0-9a-f]{2}){8,64})\$((?:[0-9a-f]{2}){64})$/i;
const MAX_N = 2 ** 20;
const MAX_R = 32;
const MAX_P = 32;

function derive(
  password: string,
  salt: Buffer,
  keyLength: number,
  options: { N: number; r: number; p: number; maxmem?: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLength, options, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

/**
 * scrypt with a random salt in a self-describing form:
 * `scrypt$N=131072,r=8,p=1$<saltHex>$<hashHex>`. Storing the parameters lets a
 * later release raise the cost and still verify, and re-hash, older rows.
 *
 * Asynchronous on purpose: `scryptSync` blocks the event loop for every login.
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await derive(password, salt, PASSWORD_SCRYPT.keyLength, {
    N: PASSWORD_SCRYPT.N,
    r: PASSWORD_SCRYPT.r,
    p: PASSWORD_SCRYPT.p,
    maxmem: PASSWORD_SCRYPT.maxmem,
  });
  return (
    `scrypt$N=${PASSWORD_SCRYPT.N},r=${PASSWORD_SCRYPT.r},p=${PASSWORD_SCRYPT.p}` +
    `$${salt.toString("hex")}$${hash.toString("hex")}`
  );
}

interface ParsedHash {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  expected: Buffer;
}

function parseStored(stored: string): ParsedHash | null {
  const modern = PARAMETERIZED.exec(stored);
  if (modern) {
    const [, n, r, p, saltHex, hashHex] = modern;
    if (n === undefined || r === undefined || p === undefined) return null;
    const salt = Buffer.from(saltHex!, "hex");
    const expected = Buffer.from(hashHex!, "hex");
    const N = Number(n);
    const rr = Number(r);
    const pp = Number(p);
    if (!Number.isSafeInteger(N) || !Number.isSafeInteger(rr) || !Number.isSafeInteger(pp)) {
      return null;
    }
    if (N < 2 || N > MAX_N || (N & (N - 1)) !== 0) return null;
    if (rr < 1 || rr > MAX_R || pp < 1 || pp > MAX_P) return null;
    if (salt.length < 8 || salt.length > 64) return null;
    if (expected.length !== KEY_LENGTH) return null;
    return { N, r: rr, p: pp, salt, expected };
  }

  // Rows written before the parameters were stored. They were produced with
  // the old `scryptSync` defaults and must keep working after the upgrade.
  const legacy = LEGACY.exec(stored);
  if (!legacy) return null;
  const salt = Buffer.from(legacy[1]!, "hex");
  const expected = Buffer.from(legacy[2]!, "hex");
  if (salt.length < 8 || salt.length > 64 || expected.length !== KEY_LENGTH) return null;
  return { N: 16_384, r: 8, p: 1, salt, expected };
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parseStored(stored);
  if (!parsed) return false;

  try {
    const actual = await derive(password, parsed.salt, parsed.expected.length, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
      // The default 32 MiB cap is below the 2^17 cost; allow what the stored
      // parameters need without accepting an unbounded value from the row.
      maxmem:
        parsed.N >= PASSWORD_SCRYPT.N / 2
          ? PASSWORD_SCRYPT.maxmem
          : 128 * parsed.N * parsed.r * 2,
    });
    return (
      parsed.expected.length === actual.length &&
      timingSafeEqual(parsed.expected, actual)
    );
  } catch {
    return false;
  }
}

/**
 * True when a successful verification should be followed by a write with the
 * current parameters: the row predates parameter storage or uses a lower cost.
 */
export function needsPasswordRehash(stored: string): boolean {
  const parsed = parseStored(stored);
  if (!parsed) return false;
  return (
    parsed.N < PASSWORD_SCRYPT.N ||
    parsed.r !== PASSWORD_SCRYPT.r ||
    parsed.p !== PASSWORD_SCRYPT.p ||
    parsed.expected.length !== PASSWORD_SCRYPT.keyLength
  );
}
