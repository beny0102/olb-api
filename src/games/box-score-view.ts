import {
  boxScore,
  type BoxBattingLine,
  type BoxPitchingLine,
  type GameStatus,
  type StoredEvent,
} from "@olb/contract/domain";

/** The public-safe identity a game's roster contributes to its box score. */
export interface BoxPlayerReference {
  playerId: string;
  name: string;
  jersey: string | null;
  position: string | null;
}

export interface PlayerBattingLine {
  playerId: string;
  name: string;
  jersey: string | null;
  position: string | null;
  pa: number;
  ab: number;
  r: number;
  h: number;
  doubles: number;
  triples: number;
  hr: number;
  rbi: number;
  bb: number;
  so: number;
  hbp: number;
  avg: number | null;
}

export interface PlayerPitchingLine {
  playerId: string;
  name: string;
  jersey: string | null;
  position: string | null;
  pitches: number;
  outs: number;
  battersFaced: number;
  h: number;
  r: number;
  bb: number;
  so: number;
}

export interface TeamBoxScore {
  runs: number;
  hits: number;
  errors: number;
  linescore: (number | null)[];
  batting: PlayerBattingLine[];
  pitching: PlayerPitchingLine[];
}

export interface GameBoxScore {
  gameId: string;
  status: GameStatus;
  home: TeamBoxScore;
  away: TeamBoxScore;
  unofficial: true;
}

/** Domain position codes in the labels this API has always published. */
const POSITION_LABELS: Record<string, string> = {
  "1": "P",
  "2": "C",
  "3": "1B",
  "4": "2B",
  "5": "3B",
  "6": "SS",
  "7": "LF",
  "8": "CF",
  "9": "RF",
  DH: "DH",
  PH: "PH",
  PR: "PR",
};

/** A player without roster identity gets a label, never a leaked name. */
const ANONYMOUS_NAME = "Jugador";

function positionLabel(position: string | null): string | null {
  if (position === null) return null;
  return POSITION_LABELS[position] ?? position;
}

function battingLine(
  line: BoxBattingLine,
  players: ReadonlyMap<string, BoxPlayerReference>,
): PlayerBattingLine {
  const ref = players.get(line.playerId);
  return {
    playerId: line.playerId,
    name: ref?.name ?? ANONYMOUS_NAME,
    jersey: ref?.jersey ?? null,
    position: positionLabel(line.position) ?? ref?.position ?? null,
    pa: line.pa,
    ab: line.ab,
    r: line.r,
    h: line.h,
    doubles: line.doubles,
    triples: line.triples,
    hr: line.hr,
    rbi: line.rbi,
    bb: line.bb,
    so: line.so,
    hbp: line.hbp,
    // The old projection answered null for a player with no at-bats.
    avg: line.ab === 0 ? null : line.avg,
  };
}

function pitchingLine(
  line: BoxPitchingLine,
  players: ReadonlyMap<string, BoxPlayerReference>,
): PlayerPitchingLine {
  const ref = players.get(line.playerId);
  return {
    playerId: line.playerId,
    name: ref?.name ?? ANONYMOUS_NAME,
    jersey: ref?.jersey ?? null,
    position: ref?.position ?? null,
    pitches: line.pitches,
    outs: line.outs,
    battersFaced: line.battersFaced,
    h: line.h,
    r: line.r,
    bb: line.bb,
    so: line.so,
  };
}

/**
 * Domain box score adapted to the public response shape: roster labels and
 * position names stay as clients already receive them, and anonymous players
 * are kept instead of dropped.
 */
export function boxScoreView(
  gameId: string,
  events: readonly StoredEvent[],
  players: ReadonlyMap<string, BoxPlayerReference>,
): GameBoxScore {
  const box = boxScore(events);
  const team = (side: typeof box.home): TeamBoxScore => ({
    runs: side.runs,
    hits: side.hits,
    errors: side.errors,
    linescore: side.linescore,
    batting: side.batting.map((line) => battingLine(line, players)),
    pitching: side.pitching.map((line) => pitchingLine(line, players)),
  });

  return {
    gameId,
    status: box.status,
    home: team(box.home),
    away: team(box.away),
    unofficial: true,
  };
}
