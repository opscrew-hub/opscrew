import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BESZEL_SETUP_COMMAND } from "./addon-parts";

const HAVE_SH = spawnSync("sh", ["-c", "exit 0"], { encoding: "utf8" }).status === 0;

describe.skipIf(!HAVE_SH || process.platform === "win32")(
  "Beszel's setup in sh, with fakes for curl and sleep (113)",
  { timeout: 60_000 },
  () => {
    const dirs: string[] = [];
    afterEach(async () => {
      for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
    });

    /** Runs it against a hub whose user has `hubPassword`; `login` is the status of another one. */
    async function run(hubPassword: string, login: string) {
      const root = await mkdtemp(join(tmpdir(), "opscrew-beszel-"));
      dirs.push(root);
      const bin = join(root, "bin");
      await mkdir(bin);
      await writeFile(join(root, "beszel_password"), "kept");
      await writeFile(join(root, "beszel_token"), "agents");
      const fakes: Record<string, string> = {
        curl: [
          'for last; do :; done; case "$last" in *first-run) given= ;; *) given=$(cat) ;; esac',
          `echo "\${last##*/api}" >> "${root}/calls"`,
          'case "$last" in',
          `  */first-run) echo '{"firstRun":false}' ;;`,
          "  */create-user) exit 22 ;;",
          "  */auth-with-password)",
          `    case "$given" in *'"${hubPassword}\\"'*) echo '{"token":"session"}' ;;`,
          `      *) case " $* " in *http_code*) printf '${login}' ;; *) exit 22 ;; esac ;; esac ;;`,
          `  */universal-token) case "$given" in *session*agents*) ;; *) exit 22 ;; esac ;;`,
          "esac",
        ].join("\n"),
        // A pause ends the test's third round; \`infinity\` ends the work.
        sleep: `echo "$1" >> "${root}/sleeps"; [ "$1" != infinity ] || exit 0
[ "$(grep -c . "${root}/sleeps")" -lt 3 ] || kill "$PPID"`,
      };
      for (const [name, body] of Object.entries(fakes)) {
        await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`);
        await chmod(join(bin, name), 0o755);
      }
      const done = spawnSync("sh", ["-c", BESZEL_SETUP_COMMAND.replaceAll("/run/secrets", root)], {
        encoding: "utf8",
        env: { PATH: `${bin}:${process.env.PATH}`, BESZEL_USER_EMAIL: "admin@example.com" },
        timeout: 30_000,
      });
      const lines = async (file: string) =>
        (await readFile(join(root, file), "utf8")).trim().split("\n");
      return { done, calls: await lines("calls"), sleeps: await lines("sleeps") };
    }

    it("is done once the hub has the agents' token", async () => {
      const { done, calls, sleeps } = await run("kept", "200");
      expect(done.status, done.stderr).toBe(0);
      expect(done.stdout).toBe("The hub takes the agents of every node.\n");
      expect(calls.at(-1)).toBe("/beszel/universal-token");
      expect(sleeps).toEqual(["infinity"]);
    });

    it("leaves a hub alone whose password was changed in its dashboard", async () => {
      const { done, sleeps } = await run("changed", "400");
      expect(done.status, done.stderr).toBe(0);
      expect(done.stdout).toMatch(/^The hub has another password .*\n$/);
      expect(sleeps).toEqual(["infinity"]);
    });

    it("waits for a hub that doesn't answer yet", async () => {
      const { done, sleeps } = await run("changed", "502");
      expect(done.stdout).toBe("Waiting for the hub.\n");
      expect(sleeps).toEqual(["5", "5", "5"]);
    });
  },
);
