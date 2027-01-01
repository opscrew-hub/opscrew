/**
 * A login that is root only through Docker (the deploy user) needs the image that makes it root in
 * every apply with a root step (#784, #790): a caller that forgets it stops after the approval.
 *
 * It reads the source file by file, so it can't catch:
 * - a second apply without the image in a file that names `rootImage` for another one;
 * - an apply without it through an injected adapter (`host.apply`, `services.host`), which names no
 *   `applyHostPlan`. The adapters that add the image themselves have tests of their own.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SOURCE = join(import.meta.dirname, "..");

const OWN_REFUSED =
  "on the user's own server the plan refuses a login that is root only through Docker, before the approval";
const LOGIN_STEPS = "on a server OpsCrew created every step runs as the login";

/** The files that apply host plans without an image, and why none of their steps needs one. */
const WITHOUT: Record<string, string> = {
  "addons/run.ts": `${OWN_REFUSED}; ${LOGIN_STEPS}`,
  "portainer/run.ts": `${OWN_REFUSED}; ${LOGIN_STEPS}`,
  "provision/run.ts": `the deploy check's key: ${OWN_REFUSED}; ${LOGIN_STEPS}`,
  "runners/cloud.ts": LOGIN_STEPS,
  "runners/machine.ts": OWN_REFUSED,
  "shared/host-plan.ts": `the adapter for the user's own servers: ${OWN_REFUSED}`,
  "snapshot/cold-fence.ts": "its step refuses an image: it needs root itself or sudo",
};

/** The files with code (not only a comment) that names ssh-host's `applyHostPlan`. */
function callers(): { file: string; image: boolean }[] {
  return readdirSync(SOURCE, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !/\.test\.ts$|__fixtures__|^testing/.test(file))
    .flatMap((name) => {
      const code = readFileSync(join(SOURCE, name), "utf8")
        .split("\n")
        .filter((line) => !/^\s*(?:\*|\/\/|\/\*)/.test(line))
        .join("\n");
      if (!/\bapplyHostPlan\b/.test(code)) return [];
      const file = relative(SOURCE, join(SOURCE, name)).replaceAll("\\", "/");
      return [{ file, image: /\brootImage\b/.test(code) }];
    });
}

describe("the root image of a host plan's apply", () => {
  it("is passed by every file that applies one, or the file says why no step needs it", () => {
    const found = callers();
    expect(found.length).toBeGreaterThan(15);
    expect(
      found
        .filter((caller) => !caller.image)
        .map((caller) => caller.file)
        .sort(),
    ).toEqual(Object.keys(WITHOUT).sort());
  });
});
