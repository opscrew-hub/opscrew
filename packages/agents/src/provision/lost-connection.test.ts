// #671: a script that stops an app and starts it again must go on to its end when its SSH
// connection is lost. This finds the source files with a Docker Compose line that stops or starts
// containers and writes to the connection. Each must use the shared guard of `@opscrew/core` or be
// listed here with the reason why it needs none.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PACKAGES = fileURLToPath(new URL("../../../", import.meta.url));
const FOLDERS = ["iac-templates/src", "connectors/ssh-host/src"];

/** A line that stops or starts containers, … */
const COMPOSE = /docker compose\b.*\s(?:stop|start|rm --stop|up -d)\b/;
/** … unless its output goes to a file or to nothing, or it is a comment, a message or a unit's line. */
const HARMLESS =
  /\/dev\/null|>> |^\s*(?:\*|\/\/)|(?:fail|echo) "|printf |said\(|`docker compose [^`]*`|="docker|Exec(?:Start|Stop)=/;
const GUARD = /\b(?:finishesAlone|goesOnAlone)\(|\bfinishes: true\b/;

/** Files with such a line that need no guard of their own. */
const WITHOUT: Record<string, string> = {
  "iac-templates/src/runtime/companion-folders.ts": "in the start script, after its guard",
  "iac-templates/src/runtime/release-companions.ts": "before the switch, when nothing has stopped",
  "iac-templates/src/catalog/replica.ts": "one command each, which the next run repeats",
  "iac-templates/src/workflow/servers.ts": "recreates a service whose port is missing",
  "iac-templates/src/workflow/game-agent.ts": "in the start script, after its guard",
  "iac-templates/src/workflow/linuxgsm.ts": "only starts containers, and the next run repeats it",
  "iac-templates/src/workflow/maintenance.ts": "its lines run in the guarded maintenance step",
  "iac-templates/src/workflow/set.ts": "reads a pipeline's lines and runs none of them",
};

function sources(folder: string): string[] {
  return readdirSync(join(PACKAGES, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = `${folder}/${entry.name}`;
    if (entry.isDirectory()) {
      return /^(?:__.*__|generated|node_modules)$/.test(entry.name) ? [] : sources(path);
    }
    return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
  });
}

const writing = FOLDERS.flatMap(sources)
  .map((path) => ({ path, text: readFileSync(join(PACKAGES, path), "utf8") }))
  .filter(({ text }) =>
    text.split("\n").some((line) => COMPOSE.test(line) && !HARMLESS.test(line)),
  );

describe("scripts that stop an app (#671)", () => {
  it("finish when the connection is lost", () => {
    const without = writing
      .filter(({ path, text }) => !GUARD.test(text) && WITHOUT[path] === undefined)
      .map(({ path }) => path);
    expect(
      without,
      "Put the lines between the stop and the start in finishesAlone or goesOnAlone (@opscrew/core), or list the file above with the reason",
    ).toEqual([]);
  });

  it("lists no file without such a line", () => {
    const paths = writing.map(({ path }) => path);
    expect(Object.keys(WITHOUT).filter((path) => !paths.includes(path))).toEqual([]);
  });
});
