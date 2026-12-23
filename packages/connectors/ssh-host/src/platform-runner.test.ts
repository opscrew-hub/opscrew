import { mkdirSync } from "node:fs";
import { canonicalJson, OpsCrewError, sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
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
  SH_AVAILABLE,
  SHOP_PROJECT,
  SHOP_REPOSITORY,
  shSyntax,
} from "./__fixtures__/helpers";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { hostPlanHash } from "./hash";
import { inspectHost, inspectRunners, inspectRunnersScript } from "./inspect";
import { splitSections } from "./parse";
import { planHost, planRunner, planRunnerHost, planTeardown, planUndo } from "./plan";
import { parsePlatformRunners, platformRunnerUnitText } from "./platform-runner";
import { asDeployUser, asRoot } from "./shell";
import { stepScripts } from "./steps";
import type { DesiredPlatformRunner, HostPlan, HostStep, PlatformRunnerCalls } from "./types";

const PLATFORMS = ["gitlab", "forgejo", "gitea"] as const;
type Platform = (typeof PLATFORMS)[number];

const BINARY = "the runner\n";
const NODE = "node\n";
const RELEASES: Record<Platform, string> = {
  gitlab:
    "https://gitlab-runner-downloads.s3.amazonaws.com/v19.7.0/binaries/gitlab-runner-linux-amd64",
  forgejo:
    "https://code.forgejo.org/forgejo/runner/releases/download/v13.3.0/forgejo-runner-13.3.0-linux-amd64",
  gitea:
    "https://gitea.com/gitea/runner/releases/download/v6.2.1/gitea-runner-6.2.1-linux-amd64.xz",
};
const REPOSITORY = "https://git.example.com/team/web/shop";

function desired(
  platform: Platform,
  overrides: Partial<DesiredPlatformRunner> = {},
): DesiredPlatformRunner {
  return {
    platform,
    label: "opscrew-shop-prod",
    name: "home-shop-prod",
    repositoryUrl: REPOSITORY,
    instanceUrl: "https://git.example.com",
    version: "1.2.3",
    url: RELEASES[platform],
    sha256: sha256Hex(BINARY),
    asset: "linux-x64",
    ...(platform === "forgejo"
      ? {
          node: {
            version: "24.24.0",
            url: "https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.xz",
            sha256: sha256Hex(NODE),
          },
        }
      : {}),
    ...overrides,
  };
}

/** The Git platform's side, which records each call and whether the runner was on the server. */
function platformApi(fake: FakeHost, token = runnerToken("platform")) {
  const calls: string[] = [];
  const api: PlatformRunnerCalls = {
    register: async (runner) => {
      calls.push(`register ${JSON.stringify(runner)}`);
      return { token, id: 41, uuid: "11111111-2222-3333-4444-555555555555" };
    },
    remove: async (runner) => {
      calls.push(`remove ${JSON.stringify(runner)} on-server=${fake.runners.has(runner.app)}`);
    },
  };
  return { api, calls, token };
}

const wants = (fake: FakeHost, runner?: DesiredPlatformRunner) =>
  desiredFor(fake, { repositoryUrl: REPOSITORY, ...(runner === undefined ? {} : { runner }) });

function runnerStep(plan: HostPlan): HostStep {
  const step = plan.steps.find((item) => item.id === "platform-runner");
  if (step === undefined) throw new Error("no platform-runner step");
  return step;
}

async function installed(fake: FakeHost, platform: Platform) {
  const git = platformApi(fake);
  await provision(fake, wants(fake, desired(platform)), { platformRunner: git.api });
  return git;
}

describe.each(PLATFORMS)("the platform-runner step (%s)", (platform) => {
  it("installs the pinned runner in GitHub's runner's folder and place, and is in place afterwards", async () => {
    const fake = new FakeHost();
    const git = platformApi(fake);
    const plan = await planFor(fake, wants(fake, desired(platform)));
    const step = runnerStep(plan);
    expect(plan.steps.map((item) => item.id)).not.toContain("github-runner");
    expect(step).toMatchObject({
      state: "change",
      scope: "app",
      params: { app: "shop", user: "deploy", platform, repositoryUrl: REPOSITORY },
    });
    expect(step.title).toMatch(
      /^Install the (GitLab|Forgejo|Gitea) runner 1\.2\.3 for "shop", run as deploy, with the label opscrew-shop-prod$/,
    );
    expect(step.reason).toContain(`for ${REPOSITORY} alone`);
    expect(step.reason).toContain(sha256Hex(BINARY));

    const result = await applyApproved(fake, plan, { platformRunner: git.api });
    expect(result.applied).toContain("platform-runner");
    expect(git.calls).toEqual([
      'register {"app":"shop","name":"home-shop-prod","label":"opscrew-shop-prod"}',
    ]);
    const calls = fake.calls.filter((call) => call.name.startsWith("platform-runner"));
    expect(calls.map((call) => [call.name, call.asUser ?? "root"])).toEqual([
      ["platform-runner.check", "deploy"],
      ["platform-runner.root.apply", "root"],
      ["platform-runner.download.apply", "deploy"],
      ["platform-runner.apply", "deploy"],
      ["platform-runner.verify", "deploy"],
    ]);
    // The secrets go on stdin to the step's own script alone, and nowhere else.
    expect(calls[3]?.input).toBe(`${git.token}\n41\n11111111-2222-3333-4444-555555555555\n`);
    expect(`${canonicalJson(plan)}${hostPlanHash(plan)}`).not.toContain(git.token);
    expect(JSON.stringify(result)).not.toContain(git.token);
    for (const call of fake.calls) {
      const stdin = call.name === "platform-runner.apply" ? "" : (call.input ?? "");
      expect(`${call.command}${stdin}`).not.toContain(git.token);
    }
    for (const content of fake.files.values()) expect(content).not.toContain(git.token);

    const facts = await inspectHost(fake);
    expect(facts.runners).toEqual([
      expect.objectContaining({ app: "shop", platform, id: 41, registered: true, active: true }),
    ]);
    const next = planHost(facts, wants(fake, desired(platform)), "opscrew provision");
    expect(runnerStep(next)).toMatchObject({
      state: "in-place",
      reason: "Already registered and running (version 1.2.3).",
    });
  });

  it("registers it again when the Git host no longer lists it, although the server is as planned", async () => {
    const fake = new FakeHost();
    await installed(fake, platform);
    const plan = await planFor(fake, wants(fake, desired(platform, { listedIds: [] })));
    expect(runnerStep(plan)).toMatchObject({
      state: "change",
      params: { id: 41, rewrite: true },
      reason: expect.stringContaining("no longer lists it"),
    });
    const git = platformApi(fake);
    await applyApproved(fake, plan, { platformRunner: git.api });
    expect(git.calls).toEqual([
      'register {"app":"shop","name":"home-shop-prod","label":"opscrew-shop-prod","id":41}',
    ]);
  });

  it("asks the Git host for nothing until the runner's files are downloaded", async () => {
    const fake = new FakeHost();
    fake.failScripts.set("platform-runner.download.apply", "The runner could not be downloaded");
    const git = platformApi(fake);
    const plan = await planFor(fake, wants(fake, desired(platform)));
    await expect(applyApproved(fake, plan, { platformRunner: git.api })).rejects.toThrow(
      "could not be downloaded",
    );
    expect(git.calls).toEqual([]);
    expect(fake.runners.size).toBe(0);
  });

  it.each([false, true])(
    "removes the downloaded files when the Git host refuses the runner (the removal failing: %s)",
    async (failing) => {
      const fake = new FakeHost();
      if (failing) fake.failScripts.set("platform-runner.discard.apply", "no space left");
      const plan = await planFor(fake, wants(fake, desired(platform)));
      const api: PlatformRunnerCalls = {
        ...platformApi(fake).api,
        register: () => Promise.reject(new OpsCrewError("PROVIDER_ERROR", "the Git host said no")),
      };
      await expect(applyApproved(fake, plan, { platformRunner: api })).rejects.toThrow(
        "the Git host said no",
      );
      const calls = fake.calls.filter((call) => call.name.startsWith("platform-runner."));
      expect(calls.map((call) => [call.name, call.asUser ?? "root"]).slice(-2)).toEqual([
        ["platform-runner.download.apply", "deploy"],
        ["platform-runner.discard.apply", "deploy"],
      ]);
      expect(fake.runners.size).toBe(0);
    },
  );

  it("installs again after a run that registered it anew and then failed", async () => {
    const fake = new FakeHost();
    await installed(fake, platform);
    // The Git host deleted 41 and lists 42 under the same name; the server still runs 41.
    fake.failScripts.set("platform-runner.apply", "the connection dropped");
    const first = await planFor(fake, wants(fake, desired(platform, { listedIds: [] })));
    await expect(
      applyApproved(fake, first, { platformRunner: platformApi(fake).api }),
    ).rejects.toThrow();
    fake.failScripts.clear();
    const again = await planFor(fake, wants(fake, desired(platform, { listedIds: [42] })));
    expect(runnerStep(again)).toMatchObject({ state: "change", params: { id: 41, rewrite: true } });
    const same = await planFor(fake, wants(fake, desired(platform, { listedIds: [42, 41] })));
    expect(runnerStep(same).state).toBe("in-place");
  });

  it("finishes an install that stopped before the runner registered, or removes it", async () => {
    const fake = new FakeHost();
    await installed(fake, platform);
    Object.assign(fake.runners.get("shop") ?? {}, { registered: false, active: false, id: "-" });
    expect(runnerStep(await planFor(fake, wants(fake, desired(platform)))).state).toBe("change");
    const removal = await planFor(fake, wants(fake));
    const git = platformApi(fake);
    await applyApproved(fake, removal, { platformRunner: git.api });
    expect(git.calls).toEqual(['remove {"app":"shop"} on-server=true']);
    expect(fake.runners.size).toBe(0);
  });

  it("removes it with the app, the registration first, then the folder and its root parts", async () => {
    const fake = new FakeHost();
    await installed(fake, platform);
    const plan = planTeardown(
      await inspectHost(fake),
      { deleteData: true, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: REPOSITORY },
      "opscrew destroy",
    );
    expect(plan.steps[0]).toMatchObject({
      id: "platform-runner",
      state: "change",
      params: { app: "shop", remove: true, platform, id: 41, removeParent: true },
    });
    // The platform refuses: the server keeps the runner, and the next run does both.
    const refusing: PlatformRunnerCalls = {
      ...platformApi(fake).api,
      remove: async () => {
        throw new OpsCrewError("PROVIDER_ERROR", "the Git host is down");
      },
    };
    await expect(
      applyApproved(fake, plan, { command: "opscrew destroy", platformRunner: refusing }),
    ).rejects.toThrow("the Git host is down");
    expect(fake.runners.size).toBe(1);

    const git = platformApi(fake);
    await applyApproved(fake, plan, { command: "opscrew destroy", platformRunner: git.api });
    expect(git.calls).toEqual(['remove {"app":"shop","id":41} on-server=true']);
    expect(fake.runners.size).toBe(0);
    expect(fake.dirs.has("/srv/runners")).toBe(false);
  });

  it("is installed and removed by the deploy login on a server OpsCrew created", async () => {
    const fake = cloudServer();
    const drillImage = `busybox@sha256:${"a".repeat(64)}`;
    const plan = planRunner(await inspectRunners(fake), {
      app: "shop",
      runner: desired(platform),
      drillImage,
    });
    expect(runnerStep(plan).params.runAs).toBe("login");
    const git = platformApi(fake);
    await applyApproved(fake, plan, { platformRunner: git.api });
    expect(fake.names()).toEqual([
      "runners.inspect",
      "platform-runner.check",
      "platform-runner.tools.apply",
      "platform-runner.download.apply",
      "platform-runner.apply",
      "platform-runner.verify",
    ]);
    const removal = planRunner(await inspectRunners(fake), { app: "shop", drillImage });
    expect(removal.steps.map((step) => step.params)).toEqual([
      { app: "shop", remove: true, platform, id: 41, runAs: "login" },
    ]);
    await applyApproved(fake, removal, { platformRunner: git.api });
    expect(fake.runners.size).toBe(0);
  });

  it("gets a runner machine's plan of its own, and goes with the machine's undo", async () => {
    const fake = new FakeHost();
    const machine = {
      repositoryUrl: REPOSITORY,
      runners: [{ app: "shop", runner: desired(platform) }],
    };
    const plan = planRunnerHost(await inspectHost(fake), machine, "opscrew provision");
    const git = platformApi(fake);
    await applyApproved(fake, plan, { platformRunner: git.api });
    const undo = planUndo(await inspectHost(fake), { repositoryUrl: REPOSITORY }, "opscrew undo");
    expect(runnerStep(undo)).toMatchObject({ state: "change", params: { platform, id: 41 } });
    // Without the project's repository, the runner stays and so does the user it runs as.
    const unknown = planUndo(await inspectHost(fake), {}, "opscrew undo");
    expect(runnerStep(unknown)).toMatchObject({ state: "in-place", params: { keep: true } });
    expect(unknown.steps.find((step) => step.id === "deploy-user")?.params).toEqual({ keep: true });
  });

  it("is never installed over, or removed for, another repository's runner", async () => {
    const fake = new FakeHost();
    await installed(fake, platform);
    const other = "https://git.example.com/team/other";
    const plan = await planFor(
      fake,
      desiredFor(fake, {
        repositoryUrl: other,
        runner: desired(platform, { repositoryUrl: other }),
      }),
    );
    expect(runnerStep(plan).state).toBe("blocked");
    expect(plan.findings.map((finding) => finding.code)).toEqual(["runner-other-repository"]);
    // GitHub's runner of another repository is not taken over either, nor this one by GitHub's.
    const github = await planFor(fake, desiredFor(fake, { runner: runnerDesired() }));
    expect(github.findings.map((finding) => finding.code)).toEqual(["runner-other-repository"]);
    const shop = new FakeHost();
    await provision(shop, desiredFor(shop, { runner: runnerDesired() }), {
      runnerToken: async () => runnerToken(),
    });
    const taken = await planFor(shop, wants(shop, desired(platform)));
    expect(taken.findings[0]?.message).toContain(
      `holds the GitHub Actions runner of another repository (${SHOP_REPOSITORY})`,
    );
  });
});

describe("the platform-runner step's secrets", () => {
  it("are refused before the server sees them when they do not look like a token, and never shown", async () => {
    const fake = new FakeHost();
    const plan = await planFor(fake, wants(fake, desired("gitlab")));
    await expect(applyApproved(fake, plan)).rejects.toThrow(
      "Applying this plan needs your Git host's API for its runner, and no way to reach it was supplied.",
    );
    const odd = `${fakeSecret("generic-password", "odd")} ; rm -rf /`;
    const git = platformApi(fake, odd);
    const error = await applyApproved(fake, plan, { platformRunner: git.api }).catch(
      (caught: unknown) => caught as Error,
    );
    expect(String(error)).toContain("does not look like one");
    expect(String(error)).not.toContain(odd);
    expect(fake.names()).not.toContain("platform-runner.apply");
  });

  it("are masked in the error of a failed install", async () => {
    const fake = new FakeHost();
    fake.echoStdinOn = "platform-runner.apply";
    const git = platformApi(fake);
    const plan = await planFor(fake, wants(fake, desired("forgejo")));
    const error = (await applyApproved(fake, plan, { platformRunner: git.api }).catch(
      (caught: unknown) => caught,
    )) as Error & { hint?: string };
    expect(`${error.message} ${error.hint}`).toContain("[REDACTED:runner-token]");
    expect(`${error.message} ${error.hint}`).not.toContain(git.token);
  });

  it("refuses a download that is not the platform's official release, and a repository that is no https URL", async () => {
    const fake = new FakeHost();
    for (const bad of [
      { url: "https://example.com/v1/runner" },
      { repositoryUrl: "https://git.example.com/a/../b" },
      { repositoryUrl: "http://git.example.com/a/b" },
      { instanceUrl: "https://git.example.com/$(id)" },
      { label: "ubuntu-latest" },
    ]) {
      await expect(planFor(fake, wants(fake, desired("gitea", bad)))).rejects.toThrow("runner.");
    }
  });
});

describe("the runner's unit", () => {
  it("is GitHub's runner's, with the runner's own home and Node.js", () => {
    expect(platformRunnerUnitText("shop", "forgejo").split("\n")).toEqual([
      "[Unit]",
      "Description=Forgejo runner of shop (OpsCrew)",
      "",
      "[Service]",
      `ExecStart=/usr/bin/sg docker -c "exec env 'HOME=/srv/runners/shop/home' 'PATH=/srv/runners/shop/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' '/srv/runners/shop/runner' daemon --config /srv/runners/shop/config.yaml"`,
      "WorkingDirectory=/srv/runners/shop",
      "Restart=always",
      "RestartSec=5",
      "KillMode=control-group",
      "KillSignal=SIGTERM",
      "TimeoutStopSec=5min",
      "",
      "[Install]",
      "WantedBy=default.target",
      "",
    ]);
  });
});

describe.skipIf(!BASH_AVAILABLE)("in a real shell", { timeout: 180_000 }, () => {
  const UNIT = "/home/deploy/.config/systemd/user/opscrew-runner-shop.service";
  const DIR = "/srv/runners/shop";
  const FETCHED = "/home/deploy/.cache/opscrew-runner-shop";

  /** The deploy user on a prepared server; the "runner" records its arguments and environment. */
  function harness(): ShellHarness {
    const h = new ShellHarness();
    mkdirSync(h.native("/srv/runners"), { recursive: true });
    h.write("/var/lib/systemd/linger/deploy", "");
    h.write("/state/binary", BINARY);
    h.write("/state/node", NODE);
    h.stub(
      "curl",
      'while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift ;; https://nodejs.org/*) from=node ;; https://*) from=binary ;; esac; shift; done\ncat "$S/$from" > "$out"',
    );
    const fakeRunner = [
      "#!/bin/sh",
      `echo "$* home=$HOME" >> '${h.root}/state/args'`,
      `printf '%s' "\${CI_SERVER_TOKEN:-}\${GITEA_RUNNER_REGISTRATION_TOKEN:-}" > '${h.root}/state/env-token'`,
      `[ ! -f '${h.root}/state/refuse' ] || { echo "refused"; exit 1; }`,
      `case "$*" in *config.toml*) echo 'token = "glrt"' > '${h.root}${DIR}/config.toml' ;; *) printf '{\\n  "id": 88,\\n  "uuid": "u"\\n}\\n' > '${h.root}${DIR}/registration.json' ;; esac`,
      "",
    ].join("\n");
    h.write("/state/fake-runner", fakeRunner);
    // What `install -m 0755 <download> <folder>/runner` leaves is the stand-in for the binary.
    h.stub("xz", `for last do :; done\nmv "$last" "\${last%.xz}"`);
    h.stub(
      "tar",
      'while [ $# -gt 0 ]; do [ "$1" = -C ] && dir=$2; shift; done\nmkdir -p "$dir/bin"\necho node > "$dir/bin/node"',
    );
    h.stub("getent", `echo "deploy:x:1000:1000::${h.root}/home/deploy:/bin/bash"`, { log: false });
    h.stub("id", "echo 1000", { log: false });
    h.stub(
      "systemctl",
      `shift
case "$1" in
  show-environment|daemon-reload) exit 0 ;;
  is-active) [ -f "$S/active" ] && echo active ;;
  is-enabled) [ -f "$S/enabled" ] ;;
  enable) touch "$S/enabled"; [ -f "$S/crashes" ] || touch "$S/active" ;;
  stop) rm -f "$S/active" ;;
  disable) rm -f "$S/enabled" "$S/active" ;;
esac`,
    );
    return h;
  }

  async function scriptsOf(platform: Platform) {
    const fake = new FakeHost();
    const plan = await planFor(fake, wants(fake, desired(platform)));
    const setup = stepScripts(plan, runnerStep(plan));
    await installed(fake, platform);
    const teardown = planTeardown(
      await inspectHost(fake),
      { deleteData: true, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: REPOSITORY },
      "opscrew destroy",
    );
    return { setup, remove: stepScripts(teardown, runnerStep(teardown)) };
  }

  /** The apply with the downloaded binary swapped for the stand-in once its checksum passed. */
  const runnable = (h: ShellHarness, apply: string) =>
    apply.replace(
      'install -m 0755 "$FETCHED/runner" "$DIR/runner"',
      `cp '${h.root}/state/fake-runner' "$DIR/runner"; chmod +x "$DIR/runner"`,
    );

  it.each(PLATFORMS)("installs, checks and removes the %s runner", async (platform) => {
    const { setup, remove } = await scriptsOf(platform);
    const h = harness();
    try {
      const token = runnerToken("platform");
      const stdin = platform === "gitea" ? `${token}\n\n\n` : `${token}\n41\nuuid-1234-5678\n`;
      const apply = runnable(h, setup.apply);
      expect(apply).not.toBe(setup.apply);

      // A download that is not the pinned one stops it before anything of it runs.
      h.write("/state/binary", "tampered\n");
      const tampered = h.run(setup.download ?? "");
      expect(tampered.status).not.toBe(0);
      expect(tampered.stderr).toContain("does not match its pinned SHA-256");
      expect(h.exists(FETCHED)).toBe(false);
      expect(h.run(apply, stdin).stderr).toContain("downloaded files are gone");
      expect(h.exists(DIR)).toBe(false);
      h.write("/state/binary", BINARY);

      const downloaded = h.run(setup.download ?? "");
      expect(downloaded.status, downloaded.stderr).toBe(0);
      expect(h.exists(DIR)).toBe(false);
      const run = h.run(apply, stdin);
      expect(run.status, run.stderr).toBe(0);
      expect(h.exists(FETCHED)).toBe(false);
      expect(`${run.stdout}${run.stderr}${h.calls().join("\n")}`).not.toContain(token);
      expect(h.read("/state/args") ?? "").not.toContain(token);
      const marker = h.read(`${DIR}/.opscrew-platform-runner`);
      expect(marker).toBe(
        `platform=${platform}\nurl=${REPOSITORY}\nversion=1.2.3\nlabel=opscrew-shop-prod\nid=${platform === "gitea" ? 88 : 41}\n`,
      );
      expect(h.read(UNIT)).toBe(platformRunnerUnitText("shop", platform));
      if (platform === "gitlab") {
        expect(h.read("/state/env-token")).toBe(token);
        expect((h.read("/state/args") ?? "").replaceAll(h.root, "")).toContain(
          "register --non-interactive --config /srv/runners/shop/config.toml --name home-shop-prod --executor shell --shell bash --builds-dir /srv/runners/shop/work --cache-dir /srv/runners/shop/home/.cache home=/srv/runners/shop/home",
        );
      } else {
        const config = (h.read(`${DIR}/config.yaml`) ?? "").replaceAll(h.root, "");
        expect(config).toMatchSnapshot(`${platform} config.yaml`);
        expect(config).not.toContain(token);
      }
      if (platform === "forgejo") {
        expect(h.read(`${DIR}/token`)).toBe(token);
        expect(h.exists(`${DIR}/node/bin/node`)).toBe(true);
      }
      if (platform === "gitea") {
        expect(h.read("/state/env-token")).toBe(token);
        expect((h.read("/state/args") ?? "").replaceAll(h.root, "")).toContain(
          "register --no-interactive --config /srv/runners/shop/config.yaml --instance https://git.example.com --name home-shop-prod --labels opscrew-shop-prod:host home=/srv/runners/shop/home",
        );
      }
      expect(h.run(setup.verify).status).toBe(0);
      expect(h.run(setup.check).stdout).toContain("state=in-place");
      // What inspection reads back.
      const seen = splitSections(h.run(inspectRunnersScript()).stdout.replaceAll(h.root, ""));
      expect(parsePlatformRunners(seen.get("platform-runners")?.text ?? "")).toEqual([
        {
          app: "shop",
          platform,
          registered: true,
          active: true,
          unitCurrent: true,
          version: "1.2.3",
          label: "opscrew-shop-prod",
          repositoryUrl: REPOSITORY,
          id: platform === "gitea" ? 88 : 41,
        },
      ]);

      // A service that dies at once leaves the install unfinished, and the next run finishes it.
      h.write("/state/crashes", "");
      expect(h.run(setup.download ?? "").status).toBe(0);
      const crashed = h.run(apply, stdin);
      expect(crashed.stderr).toContain("stopped right after it started");
      expect(h.read(`${DIR}/.opscrew-platform-runner`)).toBe(
        `platform=${platform}\nurl=${REPOSITORY}\n`,
      );
      expect(h.run(setup.check).stdout).toContain("state=change");

      const removed = h.run(remove.apply);
      expect(removed.status, removed.stderr).toBe(0);
      expect(h.exists(DIR)).toBe(false);
      expect(h.exists(UNIT)).toBe(false);
      expect(h.run(remove.verify).status).toBe(0);
    } finally {
      h.dispose();
    }
  });

  it.skipIf(!SH_AVAILABLE).each(PLATFORMS)(
    "passes sh -n, alone and as the quoted command (%s)",
    async (platform) => {
      const { setup, remove } = await scriptsOf(platform);
      for (const [name, script] of [setup, remove].flatMap((set) => Object.entries(set))) {
        if (!["check", "preApply", "download", "apply", "verify", "postApply"].includes(name))
          continue;
        const text = script as string;
        expect(shSyntax(text), name).toMatchObject({ ok: true });
        expect(shSyntax(asRoot("sudo", asDeployUser(text))), name).toMatchObject({ ok: true });
      }
    },
  );

  it("says plainly that the runner was refused, or that the server's git is too old, with no token in it", async () => {
    const { setup } = await scriptsOf("gitea");
    const cloud = planRunner(await inspectRunners(cloudServer()), {
      app: "shop",
      runner: desired("gitea"),
      drillImage: `busybox@sha256:${"a".repeat(64)}`,
    });
    const h = harness();
    try {
      h.write("/state/refuse", "");
      const token = runnerToken("platform");
      expect(h.run(setup.download ?? "").status).toBe(0);
      const run = h.run(runnable(h, setup.apply), `${token}\n\n\n`);
      expect(run.stderr).toContain("The runner could not register with Gitea (refused).");
      expect(run.stderr).not.toContain(token);
      const tools = stepScripts(cloud, runnerStep(cloud)).preApply ?? "";
      h.stub("git", "echo git version 2.30.2");
      const old = h.run(tools);
      expect(old.status).not.toBe(0);
      expect(old.stderr).toContain("has git 2.30.2, and the runner needs 2.34.1 or newer");
      h.stub("git", "echo git version 2.43.0");
      const fine = h.run(tools);
      expect(fine.status, fine.stderr).toBe(0);
    } finally {
      h.dispose();
    }
  });
});
