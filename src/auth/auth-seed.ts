import {
  SEED_COMPETITION_IDS,
  SEED_ORGANIZATION_ID,
  SEED_TEAM_SEASON_IDS,
} from "../scripts/league-seed.js";
import type { AuthStore, Role, ScopeType } from "./auth.store.js";
import { hashPassword } from "./passwords.js";

/**
 * Fixed demo identities. They are fictional and deliberately separate from
 * the domain seed so `seedAuth` can run after `seedLeague` in any order of
 * catalog rows. Passwords are supplied by the caller; no default credential
 * is compiled into the API.
 */

const NAMESPACE = "0192f3d0-0000-7000-8002";

function id(value: number): string {
  return `${NAMESPACE}-${String(value).padStart(12, "0")}`;
}

const CREATED_AT = "2026-01-01T00:00:00.000Z";

export const SEED_AUTH_EMAILS = [
  "admin@liga-metropolitana.olb",
  "norte@liga-metropolitana.olb",
  "tiburones@liga-metropolitana.olb",
  "verificador@liga-metropolitana.olb",
] as const;

export interface SeedAuthPasswords {
  admin: string;
  norte: string;
  tiburones: string;
  verifier: string;
}

const PASSWORD_ENV_VARS: Record<keyof SeedAuthPasswords, string> = {
  admin: "SEED_ADMIN_PASSWORD",
  norte: "SEED_NORTE_PASSWORD",
  tiburones: "SEED_TIBURONES_PASSWORD",
  verifier: "SEED_VERIFIER_PASSWORD",
};

/**
 * Reads the four seed passwords from the environment. Seeding is the only
 * consumer: a missing value fails instead of falling back to a public demo
 * credential.
 */
export function seedPasswordsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): SeedAuthPasswords {
  const read = (field: keyof SeedAuthPasswords): string => {
    const name = PASSWORD_ENV_VARS[field];
    const value = env[name]?.trim();
    if (!value) {
      throw new Error(`${name} is required to seed auth users`);
    }
    return value;
  };

  return {
    admin: read("admin"),
    norte: read("norte"),
    tiburones: read("tiburones"),
    verifier: read("verifier"),
  };
}

interface SeedUser {
  id: string;
  email: string;
  name: string;
  passwordField: keyof SeedAuthPasswords;
}

interface SeedMembership {
  id: string;
  email: string;
  scopeType: ScopeType;
  scopeId: string;
  role: Role;
}

const USERS: SeedUser[] = [
  {
    id: id(1),
    email: SEED_AUTH_EMAILS[0],
    name: "Administración Liga Metropolitana",
    passwordField: "admin",
  },
  {
    id: id(2),
    email: SEED_AUTH_EMAILS[1],
    name: "Coordinación Zona Norte",
    passwordField: "norte",
  },
  {
    id: id(3),
    email: SEED_AUTH_EMAILS[2],
    name: "Tiburones",
    passwordField: "tiburones",
  },
  {
    id: id(4),
    email: SEED_AUTH_EMAILS[3],
    name: "Verificación Zona Norte",
    passwordField: "verifier",
  },
];

const MEMBERSHIPS: SeedMembership[] = [
  {
    id: id(101),
    email: SEED_AUTH_EMAILS[0],
    scopeType: "organization",
    scopeId: SEED_ORGANIZATION_ID,
    role: "org_admin",
  },
  {
    id: id(102),
    email: SEED_AUTH_EMAILS[1],
    scopeType: "competition",
    scopeId: SEED_COMPETITION_IDS[0],
    role: "competition_admin",
  },
  {
    id: id(103),
    email: SEED_AUTH_EMAILS[2],
    scopeType: "team_season",
    scopeId: SEED_TEAM_SEASON_IDS[0],
    role: "team_admin",
  },
  {
    id: id(104),
    email: SEED_AUTH_EMAILS[2],
    scopeType: "team_season",
    scopeId: SEED_TEAM_SEASON_IDS[0],
    role: "scorer",
  },
  {
    id: id(105),
    email: SEED_AUTH_EMAILS[3],
    scopeType: "competition",
    scopeId: SEED_COMPETITION_IDS[0],
    role: "verifier",
  },
];

/**
 * Creates the four users and their five memberships when they are missing.
 * Existing rows are never updated: a second run cannot reset a password, a
 * display name or a membership that an operator changed afterwards.
 */
export async function seedAuth(
  store: AuthStore,
  passwords: SeedAuthPasswords,
): Promise<void> {
  const userIds = new Map<string, string>();

  for (const user of USERS) {
    const existing = await store.getUserByEmail(user.email);
    if (existing) {
      userIds.set(existing.email, existing.id);
      continue;
    }

    const record = await store.createUser({
      id: user.id,
      email: user.email,
      name: user.name,
      passwordHash: await hashPassword(passwords[user.passwordField]),
      status: "active",
      createdAt: CREATED_AT,
    });
    userIds.set(record.email, record.id);
  }

  for (const membership of MEMBERSHIPS) {
    const userId = userIds.get(membership.email);
    if (userId === undefined) {
      throw new Error(`seed membership references an unknown user: ${membership.email}`);
    }

    const existing = await store.listMemberships(userId);
    if (
      existing.some(
        (row) =>
          row.scopeType === membership.scopeType &&
          row.scopeId === membership.scopeId &&
          row.role === membership.role,
      )
    ) {
      continue;
    }

    await store.upsertMembership({
      id: membership.id,
      userId,
      scopeType: membership.scopeType,
      scopeId: membership.scopeId,
      role: membership.role,
      createdAt: CREATED_AT,
    });
  }
}
