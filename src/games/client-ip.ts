import { isIP } from "node:net";

function ipv4Bytes(value: string): number[] | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const bytes = parts.map((part) => Number(part));
  if (bytes.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
    return null;
  }
  return bytes;
}

function ipv6Bytes(value: string): number[] | null {
  let input = value;
  // Mixed notation keeps an IPv4 suffix (`::ffff:192.0.2.1`); replace it with
  // two hextets before expanding the compressed groups.
  const lastColon = input.lastIndexOf(":");
  if (lastColon >= 0 && input.slice(lastColon + 1).includes(".")) {
    const suffix = ipv4Bytes(input.slice(lastColon + 1));
    if (suffix === null) return null;
    input =
      input.slice(0, lastColon + 1) +
      ((suffix[0]! << 8) | suffix[1]!).toString(16) +
      ":" +
      ((suffix[2]! << 8) | suffix[3]!).toString(16);
  }

  const halves = input.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return null;
  const words = [
    ...head,
    ...Array<string>(missing).fill("0"),
    ...tail,
  ];
  if (words.length !== 8) return null;

  const bytes: number[] = [];
  for (const word of words) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(word)) return null;
    const parsed = Number.parseInt(word, 16);
    bytes.push((parsed >> 8) & 0xff, parsed & 0xff);
  }
  return bytes.length === 16 ? bytes : null;
}

/**
 * Budget key for an address. IPv4-mapped IPv6 is folded to the IPv4 address and
 * IPv6 is reduced to its /64 prefix: one subscriber normally controls a whole
 * /64, so charging each address separately would let a single client rotate
 * interface identifiers past the per-IP cap.
 */
export function normalizeClientIp(raw: string | undefined): string {
  if (!raw) return "unknown";
  let value = raw.trim();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  const zone = value.indexOf("%");
  if (zone >= 0) value = value.slice(0, zone);

  const version = isIP(value);
  if (version === 4) return value;
  if (version !== 6) return "unknown";

  const bytes = ipv6Bytes(value);
  if (bytes === null) return "unknown";

  const mapped =
    bytes.slice(0, 10).every((byte) => byte === 0) &&
    bytes[10] === 0xff &&
    bytes[11] === 0xff;
  if (mapped) return bytes.slice(12).join(".");

  return `${[0, 2, 4, 6]
    .map((index) => ((bytes[index]! << 8) | bytes[index + 1]!).toString(16))
    .join(":")}::/64`;
}
