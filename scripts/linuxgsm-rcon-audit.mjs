/**
 * Checks the guide's table of LinuxGSM parsers that read RCON settings (feature 091, FR-9184).
 *
 *   node scripts/linuxgsm-rcon-audit.mjs <info_game.sh> docs/guide/game-server-agent.md
 *
 * `info_game.sh` is LinuxGSM's `lgsm/modules/info_game.sh` at the commit `LINUXGSM_RELEASE` pins
 * (packages/iac-templates/src/pins.ts). Run it whenever that pin changes. It lists every
 * `fn_info_game_<name>` function that reads an RCON port, password or switch, and exits 1 when one
 * has no row in the guide's table. It reads the two files only.
 */
import { readFileSync } from "node:fs";

const HEADING = "### LinuxGSM's parsers that read RCON settings";

/** The parsers of LinuxGSM's `source` that set or use one of its RCON variables, sorted. */
function rconParsers(source) {
  const found = new Set();
  let parser;
  for (const line of source.split(/\r?\n/)) {
    const start = /^fn_info_game_([a-z0-9_]+)\s*\(\)/.exec(line);
    if (start) parser = start[1];
    else if (line === "}") parser = undefined;
    else if (parser !== undefined && !/^\s*#/.test(line) && /\brcon[a-z]+\b/.test(line)) {
      found.add(parser);
    }
  }
  return [...found].sort();
}

/** The parsers named in the first column of the table under {@link HEADING}, or `undefined`. */
function guideParsers(guide) {
  const lines = guide.split(/\r?\n/);
  const start = lines.indexOf(HEADING);
  if (start < 0) return undefined;
  const named = new Set();
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,3} /.test(line)) break;
    if (!line.startsWith("|")) continue;
    for (const [, name] of line.split("|")[1].matchAll(/`([a-z0-9_]+)`/g)) named.add(name);
  }
  return named;
}

const [infoGame, guide] = process.argv.slice(2);
if (infoGame === undefined || guide === undefined) {
  console.error("Usage: node scripts/linuxgsm-rcon-audit.mjs <info_game.sh> <guide.md>");
  process.exit(2);
}
const parsers = rconParsers(readFileSync(infoGame, "utf8"));
const named = guideParsers(readFileSync(guide, "utf8"));
if (parsers.length === 0) {
  console.error(
    `${infoGame} has no parser that reads RCON settings: is it LinuxGSM's info_game.sh?`,
  );
  process.exit(1);
}
if (named === undefined) {
  console.error(`${guide} has no section "${HEADING}".`);
  process.exit(1);
}
const missing = parsers.filter((name) => !named.has(name));
console.log(`${parsers.length} parsers read RCON settings: ${parsers.join(" ")}`);
if (missing.length > 0) {
  console.error(
    `Missing from the table in ${guide}: ${missing.join(" ")}. Add a row for each, with its family or "unverified".`,
  );
  process.exit(1);
}
console.log(`Each has a row in ${guide}.`);
