/*
 * The proof that a Pod is cut off (feature 125, D9), its two scripts run side by side with a network of
 * their own. On a real cluster it is `snapshot/drill-kubernetes.docker.test.ts` in `@opscrew/agents`.
 */
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { controlScript, cutOffScript, stillReached } from "./cut-off";

/** The programs of the Pods: `REACHES` has the addresses that answer, `LATE` those of the first round only. */
const PROGRAMS = {
  sleep: 'exec /bin/sleep "0.0$1"',
  // Time goes by with each look at the clock.
  date: 'n=$(($(cat "$CLOCK" 2> /dev/null || echo 0) + 1)); echo "$n" > "$CLOCK"; echo "$n"',
  getent: 'echo "10.0.0.4 STREAM live"',
  nc: 'case " $REACHES " in *" $4 "*) exit 0 ;; esac; [ "$(cat round)" = 1 ] && case " $LATE " in *" $4 "*) exit 0 ;; esac; exit 1',
  nslookup:
    'case " $REACHES " in *" dns "*) echo "** server can\'t find it: NXDOMAIN"; exit 1 ;; esac; echo ";; no servers could be reached"; exit 1',
};
const made: string[] = [];
afterEach(async () => {
  for (const folder of made.splice(0)) await rm(folder, { recursive: true, force: true });
});

/** Runs both; without `control` that Pod never starts. */
async function proof(o: { pod?: string; late?: string; control?: string }) {
  const root = await mkdtemp(join(tmpdir(), "cut-off-"));
  made.push(root);
  const folder = join(root, "db");
  const bin = join(root, "bin");
  for (const path of [folder, bin]) await mkdir(path);
  for (const [name, text] of Object.entries(PROGRAMS)) {
    await writeFile(join(bin, name), `#!/bin/sh\n${text}\n`);
    await chmod(join(bin, name), 0o755);
  }
  await writeFile(join(root, "copies"), "10.0.0.1 443\n");
  const run = (name: string, script: string, env: Record<string, string>) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn("sh", ["-c", script], {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          CLOCK: join(root, `clock-${name}`),
          KUBERNETES_SERVICE_HOST: "10.0.0.2",
          KUBERNETES_SERVICE_PORT: "443",
          ...env,
        },
      });
      let out = "";
      child.stdout.on("data", (chunk) => {
        out += chunk;
      });
      child.on("close", (code) => resolve({ code, out }));
    });
  const databases = [{ host: "shop-db-db", port: 5432 }];
  const control =
    o.control === undefined
      ? undefined
      : run("control", controlScript(folder, "../copies", databases), { REACHES: o.control });
  const pod = await run("pod", cutOffScript(folder), {
    REACHES: o.pod ?? "",
    LATE: o.late ?? "",
  });
  await control;
  return { passes: pod.code === 0, reached: stillReached(pod.out) };
}

describe.skipIf(process.platform === "win32")("the proof that a Pod is cut off", () => {
  it.each([
    ["the place of the copies", "10.0.0.1"],
    ["the API server", "10.0.0.2"],
    ["DNS", "dns"],
  ])("passes when only the control reaches %s", async (_what, control) => {
    expect(await proof({ control })).toEqual({ passes: true, reached: undefined });
  });

  it("waits for a policy that applies late", async () => {
    const control = "10.0.0.1 10.0.0.2 dns";
    expect(await proof({ control, late: "10.0.0.1" })).toEqual({
      passes: true,
      reached: undefined,
    });
  });

  it.each([
    ["the place of the copies", "10.0.0.1", ["copies"]],
    ["the API server and DNS", "10.0.0.2 dns", ["api", "dns"]],
    ["the app's own database", "10.0.0.4", ["database"]],
  ])("fails when the Pod reaches %s", async (_what, pod, reached) => {
    const control = "10.0.0.1 10.0.0.2 dns";
    expect(await proof({ pod, control })).toEqual({ passes: false, reached });
  });

  it.each([
    ["the control reaches nothing", ""],
    ["the control reaches only the app's database", "10.0.0.4"],
    ["the control never starts", undefined],
  ])("proves nothing when %s", async (_what, control) => {
    expect(await proof({ ...(control === undefined ? {} : { control }) })).toEqual({
      passes: false,
      reached: [],
    });
  });
});

describe("what the Pod still reached", () => {
  it.each([
    ["opscrew-cut-off copies dns", ["copies", "dns"]],
    ["before\nopscrew-cut-off\nafter", []],
    ["opscrew-drill loaded 3 4", undefined],
  ])("is read from %j", (log, reached) => expect(stillReached(log)).toEqual(reached));
});
