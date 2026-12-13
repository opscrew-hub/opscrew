/**
 * Tests for T8105 (`unlock-key` add-on, ADR 0044 D3, SC-8103):
 * - exact forced-command line format (`restrict,command="sudo -n /usr/local/sbin/opscrew-unlock <app> check" <key> opscrew-unlock:<owner>/<repo>:<app>`);
 * - replaces existing line for that exact app+repo comment, keeps other apps' & repos' keys;
 * - off removes only its own line;
 * - plan shows key fingerprint and bounds (app, source `check`, unlock script SHA-256);
 * - `deploy-key` step keeps unlock lines when rewriting deploy keys;
 * - real-shell test with stub `sudo` shows forced command ignores `SSH_ORIGINAL_COMMAND` (SC-8103);
 * - planning for another app on a shared server is refused.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyApproved,
  cloudServer,
  DEPLOY_KEY,
  desiredFor,
  ed25519PublicKey,
  ownServer,
} from "./__fixtures__/helpers";
import { BASH_AVAILABLE } from "./__fixtures__/shell-harness";
import { keyFingerprint } from "./addons";
import {
  UNLOCK_KEY_COMMENT,
  UNLOCK_KEY_LINE_RE,
  unlockKeyCommand,
  unlockKeyComment,
  unlockKeyLine,
} from "./constants";
import { unlockScriptSha256 } from "./crypt-files";
import { inspectHost } from "./inspect";
import { planAddon, planHost } from "./plan";

const DIRS: string[] = [];
afterEach(() => {
  while (DIRS.length > 0) {
    const d = DIRS.pop();
    if (d !== undefined) rmSync(d, { recursive: true, force: true });
  }
});

describe("unlock-key add-on (T8105, ADR 0044)", () => {
  it("formats the exact forced-command line and matches UNLOCK_KEY_LINE_RE strictly", () => {
    const key = ed25519PublicKey();
    expect(UNLOCK_KEY_COMMENT).toBe("opscrew-unlock:");
    expect(unlockKeyCommand("shop")).toBe("sudo -n /usr/local/sbin/opscrew-unlock shop check");
    expect(unlockKeyComment("acme/shop", "shop")).toBe("opscrew-unlock:acme/shop:shop");
    const line = unlockKeyLine(key, "acme/shop", "shop");
    expect(line).toBe(
      `restrict,command="sudo -n /usr/local/sbin/opscrew-unlock shop check" ${key} opscrew-unlock:acme/shop:shop`,
    );

    const re = new RegExp(UNLOCK_KEY_LINE_RE);
    expect(re.test(line)).toBe(true);
    for (const bad of [
      line.replace("restrict,", ""),
      line.replace(' check"', ' deploy"'),
      line.replace(' check"', ' check; id"'),
      line.replace("opscrew-unlock:", "opscrew-check:"),
    ]) {
      expect(re.test(bad)).toBe(false);
    }
  });

  it("shows key fingerprint and bounds (app, check, unlock script SHA-256), replaces only its own line, and removes only its own line", async () => {
    const fake = await ownServer();
    const key1 = ed25519PublicKey();
    const key2 = ed25519PublicKey();
    const otherAppKey = unlockKeyLine(ed25519PublicKey(), "acme/shop", "blog");
    const otherRepoKey = unlockKeyLine(ed25519PublicKey(), "other/shop", "shop");
    fake.users.get("deploy")?.keys.push(otherAppKey, otherRepoKey);

    const plan = planAddon("unlock-key", {
      app: "shop",
      runAs: "root",
      repository: "acme/shop",
      enable: { publicKey: key1 },
    });
    expect(plan.steps).toHaveLength(1);
    const step = plan.steps[0];
    expect(step?.id).toBe("unlock-key");
    expect(step?.title).toContain(keyFingerprint(key1));
    expect(step?.title).toContain(unlockKeyCommand("shop"));
    expect(step?.reason).toContain('app "shop"');
    expect(step?.reason).toContain('source "check"');
    expect(step?.reason).toContain(unlockScriptSha256());
    expect(step?.params.unlockScriptSha256).toBe(unlockScriptSha256());

    // Apply installs key1 while keeping deploy key, other app's unlock key and other repo's unlock key.
    expect((await applyApproved(fake, plan)).applied).toEqual(["unlock-key"]);
    expect(fake.users.get("deploy")?.keys).toEqual([
      DEPLOY_KEY,
      otherAppKey,
      otherRepoKey,
      unlockKeyLine(key1, "acme/shop", "shop"),
    ]);

    // Idempotent re-apply skips.
    expect(await applyApproved(fake, plan)).toEqual({ applied: [], skipped: ["unlock-key"] });

    // Replacing with key2 replaces ONLY acme/shop:shop.
    const rotate = planAddon("unlock-key", {
      app: "shop",
      runAs: "root",
      repository: "acme/shop",
      enable: { publicKey: key2 },
    });
    expect((await applyApproved(fake, rotate)).applied).toEqual(["unlock-key"]);
    expect(fake.users.get("deploy")?.keys).toEqual([
      DEPLOY_KEY,
      otherAppKey,
      otherRepoKey,
      unlockKeyLine(key2, "acme/shop", "shop"),
    ]);

    // Turning off removes ONLY acme/shop:shop.
    const off = planAddon("unlock-key", {
      app: "shop",
      runAs: "root",
      repository: "acme/shop",
      disable: {},
    });
    expect((await applyApproved(fake, off)).applied).toEqual(["unlock-key"]);
    expect(fake.users.get("deploy")?.keys).toEqual([DEPLOY_KEY, otherAppKey, otherRepoKey]);
  });

  it("survives the deploy-key step when deploy keys are rewritten", async () => {
    const fake = await ownServer();
    const key = ed25519PublicKey();
    const addPlan = planAddon("unlock-key", {
      app: "shop",
      runAs: "root",
      repository: "acme/shop",
      enable: { publicKey: key },
    });
    await applyApproved(fake, addPlan);

    // Inspect does not list the unlock key as a deploy key, and rewriting deploy keys preserves it.
    const facts = await inspectHost(fake);
    expect(facts.deployUser?.keys).toEqual([DEPLOY_KEY]);

    const secondDeployKey = ed25519PublicKey();
    const rewrite = planHost(
      facts,
      desiredFor(fake, { deploy: { user: "deploy", publicKey: secondDeployKey } }),
      "opscrew provision",
    );
    expect(rewrite.steps.find((s) => s.id === "deploy-key")?.state).toBe("change");
    await applyApproved(fake, rewrite);

    expect(fake.users.get("deploy")?.keys).toEqual([
      secondDeployKey,
      unlockKeyLine(key, "acme/shop", "shop"),
    ]);
  });

  it("works as the deploy login on a cloud server OpsCrew created", async () => {
    const fake = cloudServer();
    fake.users.set("deploy", {
      uid: 1000,
      password: false,
      keys: [DEPLOY_KEY],
      groups: ["deploy"],
    });
    const key = ed25519PublicKey();
    const plan = planAddon("unlock-key", {
      app: "shop",
      runAs: "login",
      repository: "acme/shop",
      enable: { publicKey: key },
    });
    expect((await applyApproved(fake, plan)).applied).toEqual(["unlock-key"]);
    expect(fake.users.get("deploy")?.keys).toContain(unlockKeyLine(key, "acme/shop", "shop"));
  });

  it("refuses planning unlock-key for an app that is not on a server belonging to another app", async () => {
    const fake = await ownServer();
    const facts = await inspectHost(fake);
    const key = ed25519PublicKey();

    // Server holds "shop"; planning for "blog" is refused.
    expect(() =>
      planAddon("unlock-key", {
        app: "blog",
        runAs: "root",
        repository: "acme/blog",
        facts,
        enable: { publicKey: key },
      }),
    ).toThrow(/This server belongs to "shop", not "blog"/);

    // Planning for "shop" (which IS on the server) succeeds.
    const allowed = planAddon("unlock-key", {
      app: "shop",
      runAs: "root",
      repository: "acme/shop",
      facts,
      enable: { publicKey: key },
    });
    expect(allowed.steps[0]?.id).toBe("unlock-key");
  });

  it.skipIf(!BASH_AVAILABLE)(
    "forced command ignores SSH_ORIGINAL_COMMAND when executed by sshd (SC-8103)",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "opscrew-unlock-cmd-"));
      DIRS.push(dir);
      const root = spawnSync("bash", ["-c", 'cd "$1" && pwd', "_", dir], {
        encoding: "utf8",
      }).stdout.trim();
      mkdirSync(join(dir, "bin"), { recursive: true });
      const log = `${root}/sudo.log`;
      writeFileSync(join(dir, "bin/sudo"), `#!/bin/sh\nprintf '%s\\n' "$*" > '${log}'\nexit 0\n`);
      chmodSync(join(dir, "bin/sudo"), 0o755);

      const line = unlockKeyLine(ed25519PublicKey(), "acme/shop", "shop");
      const forced = /^restrict,command="([^"]+)" /.exec(line)?.[1];
      expect(forced).toBe("sudo -n /usr/local/sbin/opscrew-unlock shop check");

      // Simulate OpenSSH executing the authorized_keys command="..." with a hostile SSH_ORIGINAL_COMMAND.
      const res = spawnSync("sh", ["-c", `PATH='${root}/bin:/usr/bin:/bin'; ${forced ?? ""}`], {
        encoding: "utf8",
        env: {
          ...process.env,
          SSH_ORIGINAL_COMMAND: "rm -rf / && cat /etc/shadow",
        },
      });
      expect(res.status, res.stderr).toBe(0);
      expect(readFileSync(join(dir, "sudo.log"), "utf8").trim()).toBe(
        "-n /usr/local/sbin/opscrew-unlock shop check",
      );
    },
  );
});
