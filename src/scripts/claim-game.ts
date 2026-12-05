import { claimLegacyGame } from "../games/game-claim.js";
import { createPool } from "../store/pg.js";
import { PostgresEventStore } from "../store/postgres.store.js";
import { PostgresLeagueStore } from "../store/postgres-league.store.js";

const USAGE =
  "usage: games:claim --game <game-uuidv7> --organization <organization-uuidv7>";

interface ClaimArguments {
  gameId: string;
  organizationId: string;
}

function parseArguments(args: readonly string[]): ClaimArguments {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag !== "--game" && flag !== "--organization") {
      throw new Error(`unknown argument ${flag}\n${USAGE}`);
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${flag} requires a value\n${USAGE}`);
    }
    values.set(flag, value);
    index += 1;
  }

  const gameId = values.get("--game");
  const organizationId = values.get("--organization");
  if (!gameId || !organizationId) throw new Error(USAGE);
  return { gameId, organizationId };
}

async function main(): Promise<void> {
  const { gameId, organizationId } = parseArguments(process.argv.slice(2));
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");

  const pool = createPool(url);
  try {
    const result = await claimLegacyGame({
      gameId,
      organizationId,
      events: new PostgresEventStore(pool),
      league: new PostgresLeagueStore(pool),
    });
    console.log(
      `claimed game ${result.game.id} for organization ${result.organization.name} (${result.organization.id})`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(
    `games:claim failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
