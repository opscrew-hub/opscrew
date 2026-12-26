import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ServiceInitStep } from "../workflow/switch";
import { swarmInitScript } from "./one-shot";

/*
 * The setup container's script in a real shell. Each command writes its name to `log`; `answers`
 * says how often in a row a command fails before it works.
 */

const SH_OK = spawnSync("sh", ["-c", "exit 0"]).status === 0;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const command = (name: string) => ["sh", "-c", `./cmd ${name}`];
const step = (n: number): ServiceInitStep => ({
  service: "db",
  ready: command("ready"),
  check: command(`check${n}`),
  run: command(`run${n}`),
});

function run(steps: ServiceInitStep[], answers: Record<string, number>) {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-one-shot-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "cmd"),
    [
      "#!/bin/sh",
      'echo "$1" >> log',
      'left="$(cat "$1.left" 2> /dev/null || echo 0)"',
      '[ "$left" -gt 0 ] || exit 0',
      'echo $((left - 1)) > "$1.left"',
      "exit 1",
    ].join("\n"),
    { mode: 0o755 },
  );
  for (const [name, failures] of Object.entries(answers)) {
    writeFileSync(join(dir, `${name}.left`), String(failures));
  }
  // No waiting: `sleep` is a function that only counts.
  const script = `sleep() { echo "sleep $1" >> log; }\n${swarmInitScript("db", steps)}`;
  const result = spawnSync("sh", ["-c", script], { cwd: dir, encoding: "utf8", timeout: 60_000 });
  const log = readFileSync(join(dir, "log"), "utf8").trim().split("\n");
  return { status: result.status, log, output: `${result.stdout}${result.stderr}` };
}

describe.skipIf(!SH_OK)("the script of a Swarm's one-time setup (#619)", () => {
  it("waits for the service, then does only the steps whose check fails, in order", () => {
    const { status, log, output } = run([step(1), step(2)], { ready: 2, check2: 1 });
    expect(status, output).toBe(0);
    expect(log).toEqual([
      ...["ready", "sleep 2", "ready", "sleep 2", "ready", "check1"],
      ...["ready", "check2", "run2"],
    ]);
    expect(output).toContain("The one-time setup of db is done.");
  });

  it("tries a step again once the service answers again, as it may have been replaced", () => {
    const { status, log } = run([step(1)], { check1: 9, run1: 1 });
    expect(status).toBe(0);
    expect(log).toEqual(["ready", "check1", "run1", "sleep 5", "ready", "check1", "run1"]);
  });

  it("fails after three tries, and does no later step", () => {
    const { status, log, output } = run([step(1), step(2)], { check1: 9, run1: 9 });
    expect(status).toBe(1);
    expect(log.filter((name) => name === "run1")).toHaveLength(3);
    expect(log).not.toContain("check2");
    expect(output).toContain("Step 1 of the one-time setup of db failed 3 times.");
  });

  it("fails without a step when the service never answers", () => {
    const { status, log, output } = run([step(1)], { ready: 9999 });
    expect(status).toBe(1);
    expect(log).not.toContain("check1");
    expect(output).toContain("The service db did not answer within 10 minutes");
  });
});
