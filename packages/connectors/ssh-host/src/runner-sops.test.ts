// Feature 116: `runner-sops` host step (T11608, FR-11608, D5, D7).
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, statSync } from "node:fs";
import { ageIdentities, ageRecipientOf, isAgeRecipient, sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import {
  applyApproved,
  cloudServer,
  desiredFor,
  planFor,
  provision,
  runnerDesired,
  runnerToken,
  SHOP_PROJECT,
  SHOP_REPOSITORY,
} from "./__fixtures__/helpers";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { inspectHost, inspectRunners } from "./inspect";
import { planRunner, planRunnerHost, planTeardown, planUndo } from "./plan";
import {
  parseRemovedRunnerAgeRecipient,
  parseRunnerAgeRecipient,
  parseRunnerSops,
  runnerSopsPaths,
} from "./runner-sops";
import { stepScripts } from "./steps";
import type { DesiredRunnerSops } from "./types";

const SOPS_VERSION = "3.13.3";
const SOPS_SHA256 = "e5bec3346a873ae91d871550f3e698c1aad962aff462a080e40f25fde17fef6b";
const SOPS_SHA256_NEXT = "53b0abacd38ef1b12a66d6c100956691b9cefce018d91f81e73ddf7438b94d77";

function sopsDesired(overrides: Partial<DesiredRunnerSops> = {}): DesiredRunnerSops {
  const version = overrides.version ?? SOPS_VERSION;
  const arch = overrides.arch ?? "amd64";
  return {
    version,
    arch,
    url:
      overrides.url ??
      `https://github.com/getsops/sops/releases/download/v${version}/sops-v${version}.linux.${arch}`,
    sha256: overrides.sha256 ?? SOPS_SHA256,
  };
}

const tokenFetch = async (kind: "registration" | "remove") => runnerToken(kind);

describe("runner-sops host step (116, FR-11608, D5, D7)", () => {
  it("installs pinned sops and generates an age key on the runner, keeps the key on a second run, and removes it cleanly", async () => {
    const fake = new FakeHost();
    const runner = runnerDesired();
    const sops = sopsDesired();

    // First run: plans change for github-runner and runner-sops.
    const firstPlan = await planFor(fake, desiredFor(fake, { runner, sops }));
    const step = firstPlan.steps.find((s) => s.id === "runner-sops");
    expect(step).toMatchObject({ state: "change", scope: "app" });
    expect(step?.reason).toContain(sops.sha256);
    expect(step?.reason).toContain("0600");

    const { result } = await provision(fake, desiredFor(fake, { runner, sops }), {
      runnerToken: tokenFetch,
    });
    expect(result.applied).toContain("runner-sops");
    const recipient = result.runnerAgeRecipients?.shop;
    expect(recipient).toBeDefined();
    expect(isAgeRecipient(recipient as string)).toBe(true);
    // The private key NEVER appears in ApplyResult or any recorded command output.
    const stored = fake.runnerSops.get("shop");
    expect(stored).toBeDefined();
    expect(JSON.stringify(result)).not.toContain(stored?.identity);
    expect(JSON.stringify(firstPlan)).not.toContain(stored?.identity);

    // Second run with the same desired sops: completely in-place, keeps the key.
    const secondPlan = await planFor(fake, desiredFor(fake, { runner, sops }));
    expect(secondPlan.steps.find((s) => s.id === "runner-sops")?.state).toBe("in-place");
    expect(fake.runnerSops.get("shop")?.identity).toBe(stored?.identity);

    // Upgrading sops to a new SHA-256 updates sops and STILL keeps the exact same age key!
    const upgraded = sopsDesired({ sha256: SOPS_SHA256_NEXT });
    const { result: upgradeResult } = await provision(
      fake,
      desiredFor(fake, { runner, sops: upgraded }),
      { runnerToken: tokenFetch },
    );
    expect(upgradeResult.applied).toContain("runner-sops");
    expect(fake.runnerSops.get("shop")?.identity).toBe(stored?.identity);
    expect(upgradeResult.runnerAgeRecipients?.shop).toBe(recipient);

    // Removing sops deletes .sops/ and reports only the removed public recipient.
    const { result: removeResult } = await provision(fake, desiredFor(fake, { runner }), {
      runnerToken: tokenFetch,
    });
    expect(removeResult.applied).toContain("runner-sops");
    expect(removeResult.removedRunnerAgeRecipients?.shop).toBe(recipient);
    expect(JSON.stringify(removeResult)).not.toContain(stored?.identity);
    expect(fake.runnerSops.has("shop")).toBe(false);
  });

  it("works in planRunner (cloud server as deploy), planRunnerHost (runner machine), planTeardown and planUndo", async () => {
    const cloud = cloudServer();
    const runner = runnerDesired();
    const sops = sopsDesired();
    const runnerPlan = planRunner(await inspectRunners(cloud), {
      app: "shop",
      runner,
      sops,
      drillImage:
        "busybox:1.38.0@sha256:a46257e06c82ad85242d0d38077d0a52d9896389ca60a1a59d3463db586e5fa4",
    });
    expect(runnerPlan.steps.map((s) => s.id)).toEqual(["github-runner", "runner-sops"]);
    const applied = await applyApproved(cloud, runnerPlan, { runnerToken: tokenFetch });
    const recipient = applied.runnerAgeRecipients?.shop;
    expect(recipient).toBeDefined();
    expect(isAgeRecipient(recipient as string)).toBe(true);

    // Removing the runner on a cloud server removes runner-sops first so removedRunnerAgeRecipients is reported.
    const removePlan = planRunner(await inspectRunners(cloud), {
      app: "shop",
      drillImage:
        "busybox:1.38.0@sha256:a46257e06c82ad85242d0d38077d0a52d9896389ca60a1a59d3463db586e5fa4",
    });
    expect(removePlan.steps.map((s) => s.id)).toEqual(["runner-sops", "github-runner"]);
    const removed = await applyApproved(cloud, removePlan, { runnerToken: tokenFetch });
    expect(removed.removedRunnerAgeRecipients?.shop).toBe(recipient);

    // Runner machine (`planRunnerHost`) and `planUndo`:
    const machine = new FakeHost();
    const hostPlan = planRunnerHost(
      await inspectHost(machine),
      { repositoryUrl: SHOP_REPOSITORY, runners: [{ app: "shop", runner, sops }] },
      "opscrew provision",
    );
    expect(hostPlan.steps.some((s) => s.id === "runner-sops" && s.state === "change")).toBe(true);
    const machineApplied = await applyApproved(machine, hostPlan, { runnerToken: tokenFetch });
    const machineRecipient = machineApplied.runnerAgeRecipients?.shop;
    expect(machineRecipient).toBeDefined();

    const undo = planUndo(
      await inspectHost(machine),
      { repositoryUrl: SHOP_REPOSITORY },
      "opscrew runner host remove box",
    );
    expect(undo.steps.some((s) => s.id === "runner-sops" && s.params.remove === true)).toBe(true);

    // Own server `planTeardown`:
    const own = new FakeHost();
    await provision(own, desiredFor(own, { runner, sops }), { runnerToken: tokenFetch });
    const td = planTeardown(
      await inspectHost(own),
      {
        app: "shop",
        projectId: SHOP_PROJECT,
        deleteData: false,
        repositoryUrl: SHOP_REPOSITORY,
      },
      "opscrew destroy",
    );
    expect(td.steps.some((s) => s.id === "runner-sops" && s.params.remove === true)).toBe(true);
    const tdResult = await applyApproved(own, td, { runnerToken: tokenFetch });
    expect(tdResult.removedRunnerAgeRecipients?.shop).toBeDefined();
  });

  it("refuses architecture or URL mismatch when planning runner-sops", async () => {
    const fake = new FakeHost({ arch: "arm64" });
    await expect(
      planFor(
        fake,
        desiredFor(fake, {
          runner: runnerDesired({ asset: "linux-arm64" }),
          sops: sopsDesired({ arch: "amd64" }),
        }),
      ),
    ).rejects.toThrow("The sops binary is for amd64, but this host is arm64.");

    await expect(
      planFor(
        fake,
        desiredFor(fake, {
          runner: runnerDesired({ asset: "linux-arm64" }),
          sops: sopsDesired({
            arch: "arm64",
            url: `https://github.com/getsops/sops/releases/download/v3.12.0/sops-v3.12.0.linux.arm64`,
          }),
        }),
      ),
    ).rejects.toThrow("The sops binary URL is not the one of version 3.13.3 for arm64.");
  });

  it("parses runner-sops inspection lines and recipient stdout safely", () => {
    const fake = new FakeHost();
    const parsed = parseRunnerSops(`shop yes 600 - ${SOPS_SHA256}\n`);
    expect(parsed.get("shop")).toEqual({
      keyPresent: true,
      keyMode: "600",
      recipient: null,
      sopsSha256: SOPS_SHA256,
    });
    expect(parseRunnerAgeRecipient("runner.ageRecipient=AGE-SECRET-KEY-1BAD\n")).toBeUndefined();
    expect(
      parseRemovedRunnerAgeRecipient("runner.removedAgeRecipient=not-a-key\n"),
    ).toBeUndefined();
    expect(runnerSopsPaths("shop")).toEqual({
      dir: "/srv/runners/shop/.sops",
      keyFile: "/srv/runners/shop/.sops/age.key",
      pubFile: "/srv/runners/shop/.sops/age.pub",
      bin: "/srv/runners/shop/.sops/sops",
    });
    expect(fake.arch).toBe("amd64");
  });
});

function hasTool(tool: string): boolean {
  try {
    execFileSync("sh", ["-c", `command -v ${tool}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const CAN_RUN_REAL_KEYGEN =
  BASH_AVAILABLE && hasTool("openssl") && hasTool("awk") && hasTool("od") && hasTool("sha256sum");

describe.runIf(CAN_RUN_REAL_KEYGEN)(
  "runner-sops real shell execution (OpenSSL + POSIX awk Bech32)",
  () => {
    it("generates a real cryptographically valid X25519 age keypair, verifies sops SHA-256, keeps key on rerun, and never prints private key", () => {
      const h = new ShellHarness();
      try {
        mkdirSync(h.native("/srv/runners"), { recursive: true });
        const fakeSopsBytes = "#!/bin/sh\necho sops-v3.13.3\n";
        const fakeSopsNextBytes = "#!/bin/sh\necho sops-v3.13.4\n";
        h.write("/state/fixture-sops", fakeSopsBytes);
        h.write("/state/fixture-sops-next", fakeSopsNextBytes);
        const fakeSopsHash = sha256Hex(fakeSopsBytes);
        const fakeSopsNextHash = sha256Hex(fakeSopsNextBytes);

        h.stub(
          "curl",
          `out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi
  shift
done
cp "$(cat "$S/curl-src")" "$out"`,
        );

        const plan = {
          schemaVersion: 1 as const,
          purpose: "setup" as const,
          app: "shop",
          steps: [],
          findings: [],
        };
        const step = {
          id: "runner-sops" as const,
          title: "Install sops",
          state: "change" as const,
          params: {
            app: "shop",
            user: "deploy",
            version: SOPS_VERSION,
            url: sopsDesired().url,
            sha256: fakeSopsHash,
            arch: "amd64",
          },
          scope: "app" as const,
        };
        const scripts = stepScripts(plan, step);

        // 1. Bad SHA-256 fails closed before installing sops or generating a key.
        h.write("/state/curl-src", `${h.root}/state/fixture-sops-next`);
        const badRun = h.run(scripts.apply);
        expect(badRun.status).not.toBe(0);
        expect(`${badRun.stdout}${badRun.stderr}`).toContain("does not match its pinned SHA-256");

        // 2. Valid SHA-256 installs sops and generates a real X25519 age keypair.
        h.write("/state/curl-src", `${h.root}/state/fixture-sops`);
        const firstRun = h.run(scripts.apply);
        expect(firstRun.status, firstRun.stderr).toBe(0);

        const recipient = parseRunnerAgeRecipient(firstRun.stdout);
        expect(recipient).toBeDefined();
        expect(isAgeRecipient(recipient as string)).toBe(true);

        const identity = (h.read("/srv/runners/shop/.sops/age.key") ?? "").trim();
        expect(ageIdentities(identity)).toEqual([identity]);
        expect(ageRecipientOf(identity)).toBe(recipient);
        expect(firstRun.stdout).not.toContain("AGE-SECRET-KEY-");
        expect(firstRun.stderr).not.toContain("AGE-SECRET-KEY-");
        expect(firstRun.stdout).not.toContain(identity);
        expect((h.read("/srv/runners/shop/.sops/age.pub") ?? "").trim()).toBe(recipient);
        if (process.platform !== "win32") {
          expect(statSync(h.native("/srv/runners/shop/.sops/age.key")).mode & 0o777).toBe(0o600);
          expect(h.run(scripts.verify).status).toBe(0);
        }

        // 3. Second run with a new sops SHA-256 upgrades sops and KEEPS the exact same key.
        const nextScripts = stepScripts(plan, {
          ...step,
          params: { ...step.params, sha256: fakeSopsNextHash },
        });
        chmodSync(h.native("/srv/runners/shop/.sops/age.key"), 0o600);
        h.write("/state/curl-src", `${h.root}/state/fixture-sops-next`);
        const secondRun = h.run(nextScripts.apply);
        expect(secondRun.status, secondRun.stderr).toBe(0);
        expect((h.read("/srv/runners/shop/.sops/age.key") ?? "").trim()).toBe(identity);
        expect(parseRunnerAgeRecipient(secondRun.stdout)).toBe(recipient);
        expect(secondRun.stdout).not.toContain(identity);

        // 4. Removal deletes .sops/ and emits only the removed public recipient.
        const removeScripts = stepScripts(plan, {
          id: "runner-sops",
          title: "Remove sops",
          state: "change",
          params: { app: "shop", remove: true },
          scope: "app",
        });
        const removeRun = h.run(removeScripts.apply);
        expect(removeRun.status, removeRun.stderr).toBe(0);
        expect(parseRemovedRunnerAgeRecipient(removeRun.stdout)).toBe(recipient);
        expect(removeRun.stdout).not.toContain(identity);
        expect(h.run(removeScripts.verify).status).toBe(0);

        // 5. A run cut off before the private key is in place leaves no key behind that has no public
        //    half, so the next run makes a pair and finishes.
        h.write("/state/curl-src", `${h.root}/state/fixture-sops`);
        const realMv = execFileSync("sh", ["-c", "command -v mv"], { encoding: "utf8" }).trim();
        h.stub(
          "mv",
          `for a do last="$a"; done
'${realMv}' "$@" || exit
case "$last" in */.sops/age.key | */.sops/age.pub) if [ -f "$S/cut" ]; then rm -f "$S/cut"; exit 1; fi ;; esac`,
        );
        h.write("/state/cut", "");
        expect(h.run(scripts.apply).status).not.toBe(0);
        expect(h.exists("/state/cut")).toBe(false);
        const afterCut = h.run(scripts.apply);
        expect(afterCut.status, afterCut.stderr).toBe(0);
        const made = (h.read("/srv/runners/shop/.sops/age.key") ?? "").trim();
        expect(ageRecipientOf(made)).toBe(parseRunnerAgeRecipient(afterCut.stdout));
      } finally {
        h.dispose();
      }
    });
  },
);
