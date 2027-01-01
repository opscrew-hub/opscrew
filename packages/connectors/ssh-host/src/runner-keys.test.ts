// Feature 127: the runner's keys besides SOPS's (T12703, FR-12703, D3, D5).
import { randomBytes } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import {
  applyApproved,
  cloudServer,
  desiredFor,
  everythingButStdin,
  planFor,
  provision,
  rejection,
  runnerDesired,
  runnerToken,
  scriptsFor,
  SHOP_PROJECT,
  SHOP_REPOSITORY,
} from "./__fixtures__/helpers";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { inspectHost, inspectRunners } from "./inspect";
import { planRunner, planTeardown } from "./plan";
import { parseRemovedRunnerKeys, parseRunnerGpgKey, parseRunnerKeys } from "./runner-keys";
import type { DesiredRunnerKey, HostPlan } from "./types";

const DRILL_IMAGE =
  "busybox:1.38.0@sha256:850f8d5ddea5167d5818f023fbbf809d9dcffc9d3c844e597e26b27b401ab7d5";
const tokenFetch = async (kind: "registration" | "remove") => runnerToken(kind);
const runner = runnerDesired();

/** A git-crypt key file, named by its SHA-256. */
function fileKey() {
  const bytes = randomBytes(140);
  const desired: DesiredRunnerKey = { kind: "given", tool: "git-crypt", id: sha256Hex(bytes) };
  return { bytes, text: bytes.toString("base64"), desired };
}

/** A dotenvx key, named by its public half. */
function textKey() {
  const hex = randomBytes(32).toString("hex");
  const id = `02${randomBytes(32).toString("hex")}`;
  const desired: DesiredRunnerKey = { kind: "given", tool: "dotenvx", id };
  return { hex, text: Buffer.from(`${hex}\n`).toString("base64"), desired };
}

const keyStep = (plan: HostPlan) => plan.steps.find((step) => step.id === "runner-sops");
const give = (fake: FakeHost, sops: DesiredRunnerKey, runnerKey?: string) =>
  provision(fake, desiredFor(fake, { runner, sops }), {
    runnerToken: tokenFetch,
    ...(runnerKey === undefined ? {} : { secrets: { runnerKey } }),
  });

describe("the runner's keys (127, FR-12703)", () => {
  it("makes an age key with no program sops, and keeps it", async () => {
    const fake = new FakeHost();
    const { plan, result } = await give(fake, { kind: "age" });
    expect(keyStep(plan)?.params).toEqual({ app: "shop", user: "deploy", kind: "age" });
    const made = fake.runnerSops.get("shop");
    expect(result.runnerAgeRecipients).toEqual({ shop: made?.recipient });
    expect(everythingButStdin(fake, plan) + JSON.stringify(result)).not.toContain(made?.identity);

    const again = await planFor(fake, desiredFor(fake, { runner, sops: { kind: "age" } }));
    expect(keyStep(again)).toMatchObject({
      state: "in-place",
      reason: expect.stringContaining(String(made?.recipient)),
    });
    const removed = await provision(fake, desiredFor(fake, { runner }), {
      runnerToken: tokenFetch,
    });
    expect(removed.result.removedRunnerKeys).toEqual({
      shop: [{ kind: "age", id: made?.recipient }],
    });
    expect(removed.result.removedRunnerAgeRecipients).toBeUndefined();
  });

  it("makes a GnuPG key, and installs gpg as root where it is missing", async () => {
    const fake = new FakeHost();
    fake.gpg = false;
    const { plan, result } = await give(fake, { kind: "gpg" });
    expect(keyStep(plan)?.reason).toContain("Installs the package gnupg.");
    expect(fake.calls.map(({ name }) => name)).toContain("runner-sops.packages");
    const key = fake.runnerKeys.get("shop")?.gpg;
    expect(result.runnerGpgKeys).toEqual({ shop: key });

    const again = await give(fake, { kind: "gpg" });
    expect(keyStep(again.plan)).toMatchObject({
      state: "in-place",
      reason: expect.stringContaining(String(key?.email)),
    });
    const removed = await provision(fake, desiredFor(fake, { runner }), {
      runnerToken: tokenFetch,
    });
    expect(removed.result.removedRunnerKeys).toEqual({
      shop: [{ kind: "gpg", id: key?.fingerprint, email: key?.email }],
    });
  });

  it("asks for gpg where the login can't install it", async () => {
    const cloud = cloudServer();
    cloud.gpg = false;
    const plan = planRunner(await inspectRunners(cloud), {
      app: "shop",
      runner,
      sops: { kind: "gpg" },
      drillImage: DRILL_IMAGE,
    });
    expect(keyStep(plan)).toMatchObject({
      state: "blocked",
      reason: expect.stringContaining("apt-get install gnupg"),
    });
    cloud.gpg = true;
    const ready = planRunner(await inspectRunners(cloud), {
      app: "shop",
      runner,
      sops: { kind: "gpg" },
      drillImage: DRILL_IMAGE,
    });
    const applied = await applyApproved(cloud, ready, { runnerToken: tokenFetch });
    expect(Object.keys(applied.runnerGpgKeys ?? {})).toEqual(["shop"]);
  });

  it.each([
    ["git-crypt", fileKey()],
    ["dotenvx", textKey()],
  ])("gives a %s key on standard input alone", async (_, { text, desired }) => {
    const fake = new FakeHost();
    const { plan, result } = await give(fake, desired, text);
    expect([...(fake.runnerKeys.get("shop")?.given.values() ?? [])]).toEqual([text]);
    const seen = everythingButStdin(fake, plan) + JSON.stringify(result);
    const bytes = Buffer.from(text, "base64");
    for (const form of [text, bytes.toString("hex"), bytes.toString("utf8").trim()]) {
      expect(seen).not.toContain(form);
    }
    expect(keyStep(plan)?.reason).toContain("on standard input");

    // The same key again changes nothing, and needs no key at hand.
    const again = await give(fake, desired);
    expect(keyStep(again.plan)?.state).toBe("in-place");
  });

  it("keeps the earlier key beside a new one, says so, and removes both", async () => {
    const fake = new FakeHost();
    const [first, second] = [textKey(), textKey()];
    await give(fake, first.desired, first.text);
    const { plan } = await give(fake, second.desired, second.text);
    const id = "id" in first.desired ? first.desired.id : "";
    expect(keyStep(plan)?.reason).toContain(id);
    expect(keyStep(plan)?.reason).toContain("so that a rollback to an older commit still opens");
    expect(fake.runnerKeys.get("shop")?.given.size).toBe(2);

    const teardown = planTeardown(
      await inspectHost(fake),
      {
        app: "shop",
        projectId: SHOP_PROJECT,
        deleteData: false,
        repositoryUrl: SHOP_REPOSITORY,
      },
      "opscrew destroy",
    );
    expect(keyStep(teardown)?.reason).toContain(id);
    const removed = await applyApproved(fake, teardown, { runnerToken: tokenFetch });
    expect(removed.removedRunnerKeys?.shop).toHaveLength(2);
    expect(fake.runnerKeys.has("shop")).toBe(false);
  });

  it("leaves the keys alone with keep", async () => {
    const fake = new FakeHost();
    const key = fileKey();
    await give(fake, key.desired, key.text);
    const plan = await planFor(fake, desiredFor(fake, { runner, sops: { kind: "keep" } }));
    expect(keyStep(plan)).toBeUndefined();
  });

  it("stops before any change without the key, or with one that isn't base64", async () => {
    const fake = new FakeHost();
    const { desired } = fileKey();
    const plan = await planFor(fake, desiredFor(fake, { runner, sops: desired }));
    const before = fake.calls.length;
    const missing = await rejection(applyApproved(fake, plan, { runnerToken: tokenFetch }));
    expect(missing).toBeInstanceOf(OpsCrewError);
    const bad = await rejection(
      applyApproved(fake, plan, { runnerToken: tokenFetch, secrets: { runnerKey: "not base64" } }),
    );
    expect(bad.code).toBe("INVALID_INPUT");
    expect(fake.calls.slice(before).filter(({ name }) => name.endsWith(".apply"))).toEqual([]);
  });

  it("hides the key in every form from an error", async () => {
    const fake = new FakeHost();
    const key = textKey();
    const plan = await planFor(fake, desiredFor(fake, { runner, sops: key.desired }));
    fake.echoStdinOn = "runner-sops.apply";
    const error = await rejection(
      applyApproved(fake, plan, {
        runnerToken: tokenFetch,
        secrets: { runnerKey: key.text },
      }),
    );
    expect(`${error.message}${error.hint}`).not.toContain(key.text);
    expect(`${error.message}${error.hint}`).not.toContain(key.hex);
  });

  it("leaves out inspection and output lines that make no sense", () => {
    const id = "a".repeat(64);
    expect(
      parseRunnerKeys(
        [
          `given shop git-crypt ${id} yes`,
          `given shop other ${id} yes`,
          "given shop dotenvx ../x yes",
          "gpg blog no",
          "gpg ../x yes",
        ].join("\n"),
      ),
    ).toEqual(
      new Map([
        ["shop", { given: [{ tool: "git-crypt", id, whole: true }] }],
        ["blog", { gpg: { whole: false } }],
      ]),
    );
    expect(parseRunnerGpgKey("runner.gpgKey=x y eg==\n")).toBeUndefined();
    expect(parseRemovedRunnerKeys("runner.removedKey=age secret\n")).toEqual([]);
  });
});

describe.runIf(BASH_AVAILABLE)("the given key's script in a real shell", () => {
  it("writes the key whole for deploy alone, keeps an earlier one, and removes both", () => {
    const h = new ShellHarness();
    try {
      mkdirSync(h.native("/srv/runners"), { recursive: true });
      const scripts = (params: Record<string, string | boolean>) =>
        scriptsFor({ id: "runner-sops", params: { app: "shop", user: "deploy", ...params } });
      const keys = [fileKey(), fileKey()];
      for (const { desired, bytes, text } of keys) {
        const { apply, verify } = scripts(desired as Record<string, string>);
        const id = (desired as { id: string }).id;
        const path = `/srv/runners/shop/.sops/keys/git-crypt/${id}.key`;

        // Nothing, half of it, and another key: nothing is written.
        for (const input of ["", text, `${fileKey().text}\n`]) {
          expect(h.run(apply, input).status).not.toBe(0);
          expect(h.exists(path)).toBe(false);
        }
        const run = h.run(apply, `${text}\n`);
        // Git Bash keeps no modes, and the script insists on 0600.
        if (process.platform === "win32") continue;
        expect(run.status, run.stderr).toBe(0);
        expect(run.stdout + run.stderr).not.toContain(text);
        expect(Buffer.from(h.read(path) ?? "", "utf8")).toEqual(
          Buffer.from(bytes.toString("utf8"), "utf8"),
        );
        expect(statSync(h.native(path)).mode & 0o777).toBe(0o600);
        expect(h.run(verify).status).toBe(0);
      }
      const removal = scripts({ remove: true });
      const removed = h.run(removal.apply);
      expect(removed.status, removed.stderr).toBe(0);
      if (process.platform !== "win32") {
        expect(parseRemovedRunnerKeys(removed.stdout)).toHaveLength(2);
      }
      expect(h.run(removal.verify).status).toBe(0);
    } finally {
      h.dispose();
    }
  });
});
