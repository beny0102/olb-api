import { hasLeagueIdentity } from "../games/game-access.service.js";
import { isUuidV7 } from "../domain/uuid7.js";
import type { LeagueStore, OrganizationRecord } from "../store/league.store.js";
import type { EventStore, GameRecord } from "../store/store.js";

export interface ClaimLegacyGameInput {
  gameId: string;
  organizationId: string;
  events: EventStore;
  league: LeagueStore;
}

export interface ClaimLegacyGameResult {
  game: GameRecord;
  organization: OrganizationRecord;
}

/**
 * Assigns an organization to a legacy game that predates ownership stamping.
 * Catalog games and already-claimed legacy games are refused: normal league
 * scopes already decide those, and a claim must never rewrite that decision.
 */
export async function claimLegacyGame(
  input: ClaimLegacyGameInput,
): Promise<ClaimLegacyGameResult> {
  if (!isUuidV7(input.gameId)) {
    throw new Error("game id must be a UUIDv7");
  }
  if (!isUuidV7(input.organizationId)) {
    throw new Error("organization id must be a UUIDv7");
  }

  const leagueGame = await input.league.getGame(input.gameId);
  if (leagueGame !== null && hasLeagueIdentity(leagueGame)) {
    throw new Error("game is part of the league catalog; it already has an organization");
  }

  const game = await input.events.getGame(input.gameId);
  if (!game) throw new Error(`game ${input.gameId} not found`);
  if (game.organizationId !== null) {
    throw new Error(`game ${input.gameId} already has an organization`);
  }

  const organization = (await input.league.listOrganizations()).find(
    (candidate) => candidate.id === input.organizationId,
  );
  if (!organization) {
    throw new Error(`organization ${input.organizationId} not found`);
  }

  const claimed = await input.events.claimGame(input.gameId, input.organizationId);
  if (!claimed) {
    throw new Error(`game ${input.gameId} was claimed by another process`);
  }
  return { game: claimed, organization };
}
