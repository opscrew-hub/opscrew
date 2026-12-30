import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { finishesAlone, goesOnAlone } from "./finishes-alone";

/** The servers' shells and macOS's `sh`. GitHub's CI has all; elsewhere those there are. */
const SHELLS = ["dash", "busybox sh", "bash --posix"].filter(
  (shell) =>
    (process.env.GITHUB_ACTIONS !== undefined && process.platform === "linux") ||
    spawnSync("sh", ["-c", `${shell} -c true`], { stdio: "ignore" }).status === 0,
);

let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "finishes-alone-"));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

/** Stops an app, prints on both streams, also from a command, starts the app and ends with `$1`. */
const BODY = [
  "set -eu",
  'touch "$WORK/stopped"',
  'for _ in 1 2 3 4 5 6 7 8 9 10; do if [ -z "${LOST:-}" ] || [ -f "$WORK/gone" ]; then break; fi; sleep 0.1; done',
  "echo message >&2",
  "sh -c 'echo from a command >&2'",
  "printf 'no line break' >&2",
  'touch "$WORK/started"',
  'sh -c "exit $1"',
  'touch "$WORK/after"',
];

/** Writes the script; the empty text is its stdin. */
function writeScript(lines: readonly string[]): string {
  writeFileSync(join(work, "script.sh"), `${lines.join("\n")}\n`);
  return "";
}

function run(shell: string, lines: readonly string[], code: number, lost: boolean) {
  writeScript(lines);
  const command = `${shell} script.sh ${code}`;
  const result = spawnSync(
    "bash",
    [
      "-c",
      lost
        ? // The reader has gone, its end of the pipe closed first, before the script writes anything.
          `mkfifo pipe; (exec < pipe; exec < /dev/null; touch gone) & LOST=1 ${command} > pipe 2>&1; exit $?`
        : command,
    ],
    { cwd: work, env: { ...process.env, WORK: work }, encoding: "utf8", timeout: 20_000 },
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const there = (file: string) => existsSync(join(work, file));

describe.each(SHELLS)("finishesAlone under %s", (shell) => {
  describe.each([
    ["its result last", {}, BODY],
    [
      "results midway",
      { resultsMidway: true },
      BODY.flatMap((line) =>
        line.startsWith("echo message") ? [line, "echo saved 1", "sh -c 'echo more'"] : [line],
      ),
    ],
  ] as const)("with %s", (_what, options, body) => {
    it.each([0, 1, 3])("goes on to its end and exits %d when the connection is lost", (code) => {
      expect(run(shell, finishesAlone(body, options), code, true).status).toBe(code);
      expect(there("started")).toBe(true);
      // The body's own `set -e` still ends it at a command that fails.
      expect(there("after")).toBe(code === 0);
    });

    it("prints everything while somebody reads it", () => {
      const { status, stdout, stderr } = run(shell, finishesAlone(body, options), 3, false);
      expect(status).toBe(3);
      expect(stderr).toBe("message\nfrom a command\nno line break\n");
      expect(stdout).toBe("resultsMidway" in options ? "saved 1\nmore\n" : "");
    });
  });

  describe("goesOnAlone", () => {
    const [mode = "", stop = "", wait = "", ...rest] = BODY;
    const from = goesOnAlone("echo last", '"$WORK/said"');
    const lines = [mode, "trap 'touch \"$WORK/trapped\"' EXIT", ...from, stop, wait, ...rest];

    it.each([0, 3])(
      "goes on to its end and exits %d when the connection is lost after it",
      (code) => {
        // The reader takes the last line and goes.
        const result = spawnSync(
          "bash",
          [
            "-c",
            `mkfifo pipe; (head -n 1 < pipe > /dev/null; touch gone) & LOST=1 ${shell} script.sh ${code} > pipe 2>&1; exit $?`,
          ],
          {
            cwd: work,
            env: { ...process.env, WORK: work },
            encoding: "utf8",
            timeout: 20_000,
            input: writeScript(lines),
          },
        );
        expect(result.status).toBe(code);
        expect(there("started")).toBe(true);
        expect(there("trapped")).toBe(true);
        expect(there("said.1") || there("said.2")).toBe(false);
      },
    );

    it("stops before anything when the connection is already lost, with its traps", () => {
      expect(
        run(
          shell,
          [
            ...lines.slice(0, 2),
            'while [ ! -f "$WORK/gone" ]; do sleep 0.1; done',
            ...lines.slice(2),
          ],
          0,
          true,
        ).status,
      ).not.toBe(0);
      expect(there("stopped")).toBe(false);
    });

    it("prints everything while somebody reads it", () => {
      const { status, stdout, stderr } = run(shell, lines, 3, false);
      expect(status).toBe(3);
      expect(stdout).toBe("last\n");
      expect(stderr).toBe("message\nfrom a command\nno line break\n");
    });

    it("has written every line to a file when it ends", () => {
      writeScript([mode, ...from, "sh -c 'echo from a command'", "echo 'why: it failed' >&2"]);
      const { stdout } = spawnSync(
        "bash",
        [
          "-c",
          `for _ in 1 2 3 4 5 6 7 8 9 10; do ${shell} script.sh > log 2>&1; tail -n 1 log; done`,
        ],
        { cwd: work, env: { ...process.env, WORK: work }, encoding: "utf8", timeout: 20_000 },
      );
      expect(stdout).toBe("why: it failed\n".repeat(10));
    });
  });

  it("is needed: without it the app stays stopped", () => {
    run(shell, BODY, 0, true);
    expect(there("stopped")).toBe(true);
    expect(there("started")).toBe(false);
  });

  it("keeps the exit code under the script's own `set -e`", () => {
    const lines = ["set -eu", ...finishesAlone(["set -eu", "exit 3"], { resultsMidway: true })];
    expect(run(shell, lines, 0, false).status).toBe(3);
    expect(readFileSync(join(work, "script.sh"), "utf8")).toContain("set +e");
  });
});
