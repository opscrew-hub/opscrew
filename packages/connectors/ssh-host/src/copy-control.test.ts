import { spawnSync } from "node:child_process";
import { chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { applyApproved, desiredFor, ed25519PublicKey, provision } from "./__fixtures__/helpers";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import {
  COPY_CONTROL_BUSY_EXIT,
  COPY_CONTROL_KEY_LINE_RE,
  COPY_CONTROL_SCRIPT,
  COPY_CONTROL_VERSION,
  CopyControlStatsSchema,
  CopyControlStatusSchema,
  copyControlKeyComment,
  copyControlKeyIsolationIssues,
  copyControlKeyLine,
  copyControlPrivateKeyPath,
  copyControlPublicKeySha256,
  copyControlScriptSha256,
  copyControlStepScripts,
  planCopyControl,
  renderCopyControlScript,
} from "./copy-control";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { planHost, planTeardown } from "./plan";
import { runAsOf } from "./steps";
import { HostPlanSchema } from "./types";

const SH_AVAILABLE = spawnSync("sh", ["-c", "true"]).error === undefined;

const PREV_DIGEST = `sha256:${"a".repeat(64)}`;
const CURR_DIGEST = `sha256:${"b".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"c".repeat(64)}`;
const PREV_IMAGE = `ghcr.io/acme/shop@${PREV_DIGEST}`;
const CURR_IMAGE = `ghcr.io/acme/shop@${CURR_DIGEST}`;
const OTHER_IMAGE = `ghcr.io/acme/shop@${OTHER_DIGEST}`;
const EVIL_IMAGE_SAME_DIGEST = `evil.example.com/bad/app@${CURR_DIGEST}`;

/** Runs a rooted POSIX `sh` script with explicit env and positional args under `ShellHarness`. */
function runSh(
  harness: ShellHarness,
  scriptPathInRoot: string,
  args: readonly string[],
  env: Record<string, string | undefined> = {},
): { status: number | null; stdout: string; stderr: string } {
  const fullEnv: NodeJS.ProcessEnv = {
    ...process.env,
    LC_ALL: "C",
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) {
      delete fullEnv[k];
    } else {
      fullEnv[k] = v;
    }
  }
  const res = spawnSync(
    "sh",
    [
      "-c",
      'PATH="$1/bin:/usr/bin:/bin"; export PATH; shift; exec sh "$@"',
      "_",
      harness.root,
      harness.posix(scriptPathInRoot),
      ...args,
    ],
    {
      cwd: join(harness.dir, "work"),
      encoding: "utf8",
      env: fullEnv,
    },
  );
  if (res.error) throw res.error;
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

/** Creates a fixture copy-server app directory with fake `docker` and `flock`. */
function setupCopyFixture(
  harness: ShellHarness,
  app = "shop",
  options: {
    containerState?: { running: boolean; status: string; restarts: number };
    stats?: { cpu: string; mem: string };
    presentImages?: readonly string[];
    envImage?: string;
  } = {},
) {
  const scriptPath = COPY_CONTROL_SCRIPT;
  harness.write(scriptPath, harness.rooted(renderCopyControlScript()));
  chmodSync(harness.native(scriptPath), 0o755);

  const appDir = `/srv/apps/${app}`;
  // biome-ignore lint/suspicious/noTemplateCurlyInString: Docker Compose image variable placeholder.
  harness.write(`${appDir}/compose.yaml`, "services:\n  app:\n    image: ${APP_IMAGE}\n");
  if (options.envImage !== undefined) {
    harness.write(`${appDir}/.env`, `APP_IMAGE=${options.envImage}\n`);
  } else {
    harness.write(`${appDir}/.env`, `APP_IMAGE=${CURR_IMAGE}\n`);
  }

  // Record present images & container state in $S for fake docker.
  const present = options.presentImages ?? [CURR_IMAGE, PREV_IMAGE];
  harness.write("/state/present-images", `${present.join("\n")}\n`);

  const cState = options.containerState ?? { running: true, status: "running", restarts: 2 };
  if (cState.status !== "missing") {
    harness.write(
      `/state/container-${app}`,
      `${cState.running ? "true" : "false"} ${cState.status} ${cState.restarts}\n`,
    );
  }
  const st = options.stats ?? { cpu: "42.50%", mem: "61.25%" };
  harness.write(`/state/stats-${app}`, `${st.cpu} ${st.mem}\n`);

  harness.stub("flock", '[ ! -f "$S/deploying" ]', { log: false });
  harness.stub(
    "docker",
    `case "$1" in
  compose)
    # Expect: docker compose -p <app> -f <compose> <subcmd> ...
    proj=""
    shift
    while [ "$#" -gt 0 ]; do
      case "$1" in
        -p) proj="$2"; shift 2 ;;
        -f) shift 2 ;;
        *) break ;;
      esac
    done
    case "$1" in
      ps)
        if [ "$2" = "-aq" ]; then
          if [ -f "$S/container-$proj" ]; then echo "cid-$proj-1"; fi
        elif [ "$2" = "-q" ]; then
          if [ -f "$S/container-$proj" ] && grep -q '^true ' "$S/container-$proj"; then
            echo "cid-$proj-1"
          fi
        fi
        exit 0
        ;;
      up)
        printf 'true running 0\\n' > "$S/container-$proj"
        printf 'up proj=%s img=%s args=%s\\n' "$proj" "\${APP_IMAGE:-}" "$*" >> "$S/docker-actions.log"
        exit 0
        ;;
      stop)
        printf 'false exited 0\\n' > "$S/container-$proj"
        printf 'stop proj=%s args=%s\\n' "$proj" "$*" >> "$S/docker-actions.log"
        exit 0
        ;;
      *)
        echo "unexpected docker compose subcmd: $*" >&2
        exit 9
        ;;
    esac
    ;;
  inspect)
    # docker inspect --format ... <cid>
    cid=""
    for a do cid="$a"; done
    proj="\${cid#cid-}"
    proj="\${proj%-1}"
    if [ -f "$S/container-$proj" ]; then
      cat "$S/container-$proj"
      exit 0
    fi
    exit 1
    ;;
  stats)
    cid=""
    for a do cid="$a"; done
    proj="\${cid#cid-}"
    proj="\${proj%-1}"
    if [ -f "$S/stats-$proj" ]; then
      cat "$S/stats-$proj"
      exit 0
    fi
    exit 1
    ;;
  image)
    if [ "$2" = "inspect" ]; then
      grep -qxF -- "$3" "$S/present-images"
      exit $?
    fi
    exit 9
    ;;
  *)
    echo "unexpected docker subcmd: $*" >&2
    exit 9
    ;;
esac`,
  );
}

describe("opscrew-copy-control forced-command script (ADR 0042 D4/D6)", () => {
  it("passes POSIX sh -n, uses zero eval, and contains no bashisms", () => {
    const scripts = [renderCopyControlScript(), renderCopyControlScript({ workers: true })];
    const key = ed25519PublicKey();
    const installPlan = planCopyControl({ app: "shop", enabled: true, publicKey: key });
    const removePlan = planCopyControl({ app: "shop", enabled: false });
    const installStep = installPlan.steps[0];
    const removeStep = removePlan.steps[0];
    if (!installStep || !removeStep) throw new Error("expected steps");
    const installScripts = copyControlStepScripts(installStep);
    const removeScripts = copyControlStepScripts(removeStep);
    scripts.push(
      installScripts.check,
      installScripts.apply,
      installScripts.verify,
      removeScripts.check,
      removeScripts.apply,
      removeScripts.verify,
    );

    for (const script of scripts) {
      expect(script).not.toMatch(/\beval\b/);
      expect(script).not.toMatch(
        /(^|\s)\[\[\s|<<<|\bfunction\s+\w+|\s\$'|\$\{\w+\/\/|\bsource\s|\w+\+=\(|\[ [^\]\n]*== |\bdeclare\s|\bpushd\b/m,
      );
      if (SH_AVAILABLE) {
        const res = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });
        expect(res.status, res.stderr).toBe(0);
      }
    }
  });

  it.skipIf(!BASH_AVAILABLE)("executes status, stats, start and stop in real POSIX sh", () => {
    const harness = new ShellHarness();
    try {
      setupCopyFixture(harness, "shop", {
        containerState: { running: true, status: "running", restarts: 4 },
        stats: { cpu: "37.8%", mem: "52.1%" },
      });

      // 1. status
      const statusRes = runSh(harness, COPY_CONTROL_SCRIPT, ["shop"], {
        SSH_ORIGINAL_COMMAND: "status",
      });
      expect(statusRes.status, statusRes.stderr).toBe(0);
      expect(CopyControlStatusSchema.parse(JSON.parse(statusRes.stdout))).toEqual({
        app: "shop",
        running: true,
        status: "running",
        restarts: 4,
      });

      // 2. stats
      const statsRes = runSh(harness, COPY_CONTROL_SCRIPT, ["shop"], {
        SSH_ORIGINAL_COMMAND: "stats",
      });
      expect(statsRes.status, statsRes.stderr).toBe(0);
      expect(CopyControlStatsSchema.parse(JSON.parse(statsRes.stdout))).toEqual({
        app: "shop",
        running: true,
        cpuPercent: 37.8,
        memoryPercent: 52.1,
      });

      // 3. stop (stops ONLY app service, never volumes/DB)
      const stopRes = runSh(harness, COPY_CONTROL_SCRIPT, ["shop"], {
        SSH_ORIGINAL_COMMAND: "stop",
      });
      expect(stopRes.status, stopRes.stderr).toBe(0);
      expect(JSON.parse(stopRes.stdout)).toEqual({ app: "shop", action: "stop" });
      expect(harness.read("/state/docker-actions.log")).toContain("stop proj=shop args=stop app");

      // stats when stopped reports running: false, null metrics
      const stoppedStats = runSh(harness, COPY_CONTROL_SCRIPT, ["shop"], {
        SSH_ORIGINAL_COMMAND: "stats",
      });
      expect(stoppedStats.status).toBe(0);
      expect(CopyControlStatsSchema.parse(JSON.parse(stoppedStats.stdout))).toEqual({
        app: "shop",
        running: false,
        cpuPercent: null,
        memoryPercent: null,
      });

      // 4. start (starts ONLY app service using APP_IMAGE from copy's .env)
      const startRes = runSh(harness, COPY_CONTROL_SCRIPT, ["shop"], {
        SSH_ORIGINAL_COMMAND: `start ${CURR_IMAGE}`,
      });
      expect(startRes.status, startRes.stderr).toBe(0);
      expect(JSON.parse(startRes.stdout)).toEqual({
        app: "shop",
        action: "start",
        image: CURR_IMAGE,
      });
      expect(harness.read("/state/docker-actions.log")).toContain(
        `up proj=shop img=${CURR_IMAGE} args=up -d --no-deps --pull never app`,
      );
    } finally {
      harness.dispose();
    }
  });

  it.skipIf(!BASH_AVAILABLE)(
    "strictly refuses another app, another digest, path traversal, shell injection, unknown commands, and missing local image",
    () => {
      const harness = new ShellHarness();
      try {
        setupCopyFixture(harness, "shop");
        // Also place another app folder on disk to verify path traversal / another app cannot be touched.
        harness.write("/srv/apps/billing/compose.yaml", "services:\n  app:\n    image: x\n");
        harness.write("/srv/apps/billing/.env", `APP_IMAGE=${CURR_IMAGE}\n`);
        harness.write("/srv/apps/billing/.env.previous", `APP_IMAGE=${PREV_IMAGE}\n`);

        const refusals: {
          label: string;
          args: string[];
          cmd: string | undefined;
          expectRe: RegExp;
        }[] = [
          {
            label: "empty SSH_ORIGINAL_COMMAND",
            args: ["shop"],
            cmd: "",
            expectRe: /refused request/,
          },
          {
            label: "unset SSH_ORIGINAL_COMMAND",
            args: ["shop"],
            cmd: undefined,
            expectRe: /refused request/,
          },
          { label: "unknown command", args: ["shop"], cmd: "restart", expectRe: /refused command/ },
          { label: "exec sh", args: ["shop"], cmd: "exec sh", expectRe: /refused command/ },
          {
            label: "extra arg on status",
            args: ["shop"],
            cmd: "status billing",
            expectRe: /refused args/,
          },
          {
            label: "extra arg on stop",
            args: ["shop"],
            cmd: "stop billing",
            expectRe: /refused args/,
          },
          {
            label: "shell injection ; id",
            args: ["shop"],
            cmd: "status; id",
            expectRe: /refused request/,
          },
          {
            label: "shell injection $(id)",
            args: ["shop"],
            cmd: "status $(id)",
            expectRe: /refused request/,
          },
          {
            label: "shell injection backticks",
            args: ["shop"],
            cmd: "start `id`",
            expectRe: /refused request/,
          },
          {
            label: "shell injection pipe",
            args: ["shop"],
            cmd: "status | cat /etc/passwd",
            expectRe: /refused request/,
          },
          {
            label: "newline injection",
            args: ["shop"],
            cmd: "status\nid",
            expectRe: /refused request/,
          },
          {
            label: "path traversal in command",
            args: ["shop"],
            cmd: "start ../billing",
            expectRe: /refused request/,
          },
          {
            label: "path traversal in app arg",
            args: ["../billing"],
            cmd: "status",
            expectRe: /refused app/,
          },
          {
            label: "slash in app arg",
            args: ["shop/billing"],
            cmd: "status",
            expectRe: /refused app/,
          },
          {
            label: "another app passed as extra positional arg",
            args: ["shop", "billing"],
            cmd: "status",
            expectRe: /refused args/,
          },
          {
            label: "a rollback, which only a deploy or app's own controller does",
            args: ["shop"],
            cmd: `rollback ${PREV_DIGEST}`,
            expectRe: /refused command/,
          },
          {
            label: "a start that names no release",
            args: ["shop"],
            cmd: "start",
            expectRe: /refused args/,
          },
          {
            label: "a release by its tag",
            args: ["shop"],
            cmd: "start ghcr.io/acme/shop:latest",
            expectRe: /refused image/,
          },
          {
            label: "a digest alone",
            args: ["shop"],
            cmd: `start ${CURR_DIGEST}`,
            expectRe: /refused image/,
          },
          {
            label: "the release before",
            args: ["shop"],
            cmd: `start ${PREV_IMAGE}`,
            expectRe: /refused release/,
          },
          {
            label: "a release never deployed here",
            args: ["shop"],
            cmd: `start ${OTHER_IMAGE}`,
            expectRe: /refused release/,
          },
          {
            label: "another repository with the same digest",
            args: ["shop"],
            cmd: `start ${EVIL_IMAGE_SAME_DIGEST}`,
            expectRe: /refused release/,
          },
          {
            label: "non-existent app folder",
            args: ["no-such-app"],
            cmd: "status",
            expectRe: /refused app-dir/,
          },
        ];

        for (const tc of refusals) {
          const res = runSh(harness, COPY_CONTROL_SCRIPT, tc.args, {
            SSH_ORIGINAL_COMMAND: tc.cmd,
          });
          expect(res.status, tc.label).not.toBe(0);
          expect(res.stderr, tc.label).toMatch(tc.expectRe);
        }

        // No refusal above changed a container.
        expect(harness.read("/state/docker-actions.log")).toBeUndefined();

        harness.write("/state/present-images", "\n");
        const missingStart = runSh(harness, COPY_CONTROL_SCRIPT, ["shop"], {
          SSH_ORIGINAL_COMMAND: `start ${CURR_IMAGE}`,
        });
        expect(missingStart.status).toBe(3);
        expect(missingStart.stderr).toMatch(/refused image-missing/);
      } finally {
        harness.dispose();
      }
    },
  );
});

describe.skipIf(!BASH_AVAILABLE)("a web copy while something else is at work there", () => {
  it.each([`start ${CURR_IMAGE}`, "stop"])("answers busy to %s and changes nothing", (command) => {
    const harness = new ShellHarness();
    try {
      setupCopyFixture(harness, "shop");
      const run = (request: string) =>
        runSh(harness, COPY_CONTROL_SCRIPT, ["shop"], { SSH_ORIGINAL_COMMAND: request });
      const busy = {
        status: COPY_CONTROL_BUSY_EXIT,
        stdout: '{"app":"shop","action":"busy"}\n',
        stderr: "",
      };
      harness.write("/state/deploying", "");
      expect(run(command)).toEqual(busy);
      // Reading never waits for a deploy.
      expect(run("status").status).toBe(0);
      expect(run("stats").status).toBe(0);
      harness.stub("flock", "exit 0", { log: false });
      for (const hold of ["", `rotation ${"a".repeat(64)}\n`, "promotion p1\n"]) {
        harness.write("/srv/apps/shop/.snapshots/.held", hold);
        expect(run(command)).toEqual(busy);
      }
      rmSync(harness.native("/srv/apps/shop/.snapshots/.held"));
      harness.write("/srv/apps/shop/.maintenance", "{}\n");
      expect(run(command)).toEqual(busy);
      expect(harness.read("/state/docker-actions.log")).toBeUndefined();
    } finally {
      harness.dispose();
    }
  });
});

describe("copy-control host step, inspection, and D4 isolation (ADR 0042 D4/D10)", () => {
  const KEY_A = ed25519PublicKey();
  const KEY_B = ed25519PublicKey();

  it("changes hostPlanHash on key or script changes, runs as root, and refuses private keys", () => {
    const planA = planCopyControl({ app: "shop", enabled: true, publicKey: KEY_A });
    const planB = planCopyControl({ app: "shop", enabled: true, publicKey: KEY_B });
    const planV2 = planCopyControl({
      app: "shop",
      enabled: true,
      publicKey: KEY_A,
      scriptVersion: COPY_CONTROL_VERSION + 1,
      scriptSha256: "f".repeat(64),
    });

    const stepA = planA.steps[0];
    if (!stepA) throw new Error("expected step");
    expect(stepA.id).toBe("copy-control");
    expect(stepA.state).toBe("change");
    expect(runAsOf(stepA)).toBe("root");
    expect(stepA.params).toEqual({
      app: "shop",
      scriptVersion: COPY_CONTROL_VERSION,
      scriptSha256: copyControlScriptSha256(),
      publicKey: KEY_A.split(" ").slice(0, 2).join(" "),
      publicKeySha256: copyControlPublicKeySha256(KEY_A),
    });

    expect(hostPlanHash(planA)).not.toBe(hostPlanHash(planB));
    expect(hostPlanHash(planA)).not.toBe(hostPlanHash(planV2));

    // Verify private key path convention and strict refusal of private keys in plan/keyLine.
    expect(copyControlPrivateKeyPath("shop")).toBe("/srv/apps/shop/.controllers/copy-control.key");
    const fakePrivKey = "-----BEGIN PRIVATE KEY-----";
    expect(() => planCopyControl({ app: "shop", enabled: true, publicKey: fakePrivKey })).toThrow(
      /public key/i,
    );
    expect(() => copyControlKeyLine(fakePrivKey, "shop")).toThrow(/public key/i);

    const line = copyControlKeyLine(KEY_A, "shop");
    expect(line).toMatch(new RegExp(COPY_CONTROL_KEY_LINE_RE));
    expect(line).toContain(`restrict,command="${COPY_CONTROL_SCRIPT} shop"`);
    expect(line).toContain(copyControlKeyComment("shop"));
  });

  it("installs, settles via inspectHost, updates on key/script change, and removes cleanly on disable & teardown", async () => {
    const fake = new FakeHost();
    await provision(fake, desiredFor(fake));

    const initialFacts = await inspectHost(fake);
    expect(initialFacts.copyControl).toBeUndefined();
    expect(initialFacts.deployUser?.copyControlKeys).toEqual([]);

    // 1. Install via planHost with desired.copyControl
    const desiredA = desiredFor(fake, { copyControl: { publicKey: KEY_A } });
    const planA = planHost(initialFacts, desiredA, "opscrew provision");
    expect(() => HostPlanSchema.parse(planA)).not.toThrow();
    expect(planA.findings).toEqual([]);
    const stepA = planA.steps.find((s) => s.id === "copy-control");
    expect(stepA?.state).toBe("change");

    await applyApproved(fake, planA);

    // 2. Re-inspect and settle cleanly to in-place
    const afterInstall = await inspectHost(fake);
    expect(afterInstall.copyControl).toEqual({
      version: COPY_CONTROL_VERSION,
      script: { mode: "755", owner: "root:root", sha256: copyControlScriptSha256() },
    });
    expect(afterInstall.deployUser?.copyControlKeys).toEqual([
      copyControlKeyLine(KEY_A, desiredA.app),
    ]);
    // Copy-control key stays out of plain deployUser.keys, and deploy-key keeps it.
    expect(afterInstall.deployUser?.keys).toEqual([desiredA.deploy.publicKey]);

    const settled = planHost(afterInstall, desiredA, "opscrew provision");
    expect(settled.steps.find((s) => s.id === "copy-control")?.state).toBe("in-place");
    expect(settled.steps.find((s) => s.id === "deploy-key")?.state).toBe("in-place");

    // 2b. Non-root group ownership (e.g. root:deploy) is NOT treated as in-place
    fake.fileModes.set(COPY_CONTROL_SCRIPT, "0:deploy:755");
    const wrongGroupFacts = await inspectHost(fake);
    expect(wrongGroupFacts.copyControl?.script?.owner).toBe("root:deploy");
    expect(
      planHost(wrongGroupFacts, desiredA, "opscrew provision").steps.find(
        (s) => s.id === "copy-control",
      )?.state,
    ).toBe("change");
    fake.fileModes.set(COPY_CONTROL_SCRIPT, "0:0:755");

    // 3. Key rotation changes hash and plans an update
    const desiredB = desiredFor(fake, { copyControl: { publicKey: KEY_B } });
    const rotatePlan = planHost(afterInstall, desiredB, "opscrew provision");
    expect(rotatePlan.steps.find((s) => s.id === "copy-control")?.state).toBe("change");
    expect(hostPlanHash(rotatePlan)).not.toBe(hostPlanHash(settled));
    await applyApproved(fake, rotatePlan);

    const afterRotate = await inspectHost(fake);
    expect(afterRotate.deployUser?.copyControlKeys).toEqual([
      copyControlKeyLine(KEY_B, desiredB.app),
    ]);

    // 4. Script drift on server is detected by inspectHost and repaired
    fake.files.set(
      COPY_CONTROL_SCRIPT,
      "#!/bin/sh\n# opscrew-copy-control version 1\necho stale\n",
    );
    const afterScriptDrift = await inspectHost(fake);
    const repairPlan = planHost(afterScriptDrift, desiredB, "opscrew provision");
    expect(repairPlan.steps.find((s) => s.id === "copy-control")?.state).toBe("change");
    await applyApproved(fake, repairPlan);
    const afterRepair = await inspectHost(fake);
    expect(afterRepair.copyControl?.script?.sha256).toBe(copyControlScriptSha256());

    // 5. Removing copyControl from DesiredHost plans removal and clears host cleanly
    const removePlan = planHost(afterRepair, desiredFor(fake), "opscrew provision");
    const removeStep = removePlan.steps.find((s) => s.id === "copy-control");
    expect(removeStep?.state).toBe("change");
    expect(removeStep?.params).toEqual({
      app: desiredA.app,
      remove: true,
      removeScript: true,
    });
    await applyApproved(fake, removePlan);

    const afterRemove = await inspectHost(fake);
    expect(afterRemove.copyControl).toBeUndefined();
    expect(afterRemove.deployUser?.copyControlKeys).toEqual([]);
    expect(afterRemove.deployUser?.keys).toEqual([desiredA.deploy.publicKey]);
    expect(
      planHost(afterRemove, desiredFor(fake), "opscrew provision").steps.find(
        (s) => s.id === "copy-control",
      ),
    ).toBeUndefined();

    // 6. Re-install and verify planTeardown removes copy-control too
    await applyApproved(
      fake,
      planCopyControl({ app: desiredA.app, enabled: true, publicKey: KEY_A }),
    );
    const beforeTeardown = await inspectHost(fake);
    const teardown = planTeardown(
      beforeTeardown,
      { app: desiredA.app, projectId: desiredA.projectId, deleteData: false },
      "opscrew destroy",
    );
    expect(teardown.steps.find((s) => s.id === "copy-control")?.params).toEqual({
      app: desiredA.app,
      remove: true,
      removeScript: true,
    });
    await applyApproved(fake, teardown);
    const afterTeardown = await inspectHost(fake);
    expect(afterTeardown.copyControl).toBeUndefined();
    expect(afterTeardown.deployUser?.copyControlKeys).toEqual([]);
  });

  it("enforces ADR 0042 D4 isolation: refuses shared copy servers (otherApps) and misplaced copy-control keys", async () => {
    const fake = new FakeHost();
    await provision(
      fake,
      desiredFor(fake, {
        app: "billing",
        projectId: "proj-billing",
        hostnames: ["billing.example.com"],
      }),
    );
    const sharedFacts = await inspectHost(fake);

    // planHost refuses installing copy-control for "shop" on a server hosting "billing"
    const sharedPlan = planHost(
      sharedFacts,
      desiredFor(fake, {
        app: "shop",
        projectId: "proj-shop",
        hostnames: ["shop.example.com"],
        copyControl: { publicKey: KEY_A },
      }),
      "opscrew provision",
    );
    expect(sharedPlan.steps.find((s) => s.id === "copy-control")?.state).toBe("blocked");
    expect(sharedPlan.findings.some((f) => f.code === "copy-control-shared-server")).toBe(true);

    // Standalone planCopyControl refuses explicit otherApps too
    const explicitOther = planCopyControl({
      app: "shop",
      enabled: true,
      publicKey: KEY_A,
      otherApps: ["billing"],
    });
    expect(explicitOther.steps[0]?.state).toBe("blocked");
    expect(explicitOther.findings.some((f) => f.code === "copy-control-shared-server")).toBe(true);

    // Unrestricted placement of the copy-control public key on the copy itself is refused
    const cleanFake = new FakeHost();
    await provision(cleanFake, desiredFor(cleanFake));
    cleanFake.users.get("deploy")?.keys.push(KEY_A);
    const misplacedFacts = await inspectHost(cleanFake);
    const misplacedPlan = planHost(
      misplacedFacts,
      desiredFor(cleanFake, { copyControl: { publicKey: KEY_A } }),
      "opscrew provision",
    );
    expect(misplacedPlan.steps.find((s) => s.id === "copy-control")?.state).toBe("blocked");
    expect(misplacedPlan.findings.some((f) => f.code === "copy-control-key-misplaced")).toBe(true);

    // Multi-server D4 isolation check across app + copies + other servers
    const cleanAppFacts = {
      apps: [],
      deployUser: { groups: ["deploy"], keys: [KEY_B], copyControlKeys: [], previewKeys: [] },
      previews: [],
      runners: [],
    };
    const cleanCopyFacts = {
      apps: [],
      deployUser: {
        groups: ["deploy"],
        keys: [KEY_B],
        copyControlKeys: [copyControlKeyLine(KEY_A, "shop")],
        previewKeys: [],
      },
      previews: [],
      runners: [],
    };

    expect(
      copyControlKeyIsolationIssues({
        app: "shop",
        publicKey: KEY_A,
        servers: [
          { name: "app", role: "app", facts: cleanAppFacts },
          { name: "web-2", role: "copy", facts: cleanCopyFacts },
        ],
      }),
    ).toEqual([]);

    // Key appearing on `app` itself (non-copy) is refused
    const onAppIssues = copyControlKeyIsolationIssues({
      app: "shop",
      publicKey: KEY_A,
      servers: [
        {
          name: "app",
          role: "app",
          facts: {
            ...cleanAppFacts,
            deployUser: { groups: ["deploy"], keys: [KEY_A], copyControlKeys: [], previewKeys: [] },
          },
        },
        { name: "web-2", role: "copy", facts: cleanCopyFacts },
      ],
    });
    expect(onAppIssues).toHaveLength(1);
    expect(onAppIssues[0]).toMatch(/app.*holds the copy-control public key/i);

    // Key bound to another app on a copy server is refused
    const wrongAppIssues = copyControlKeyIsolationIssues({
      app: "shop",
      publicKey: KEY_A,
      servers: [
        {
          name: "web-2",
          role: "copy",
          facts: {
            ...cleanCopyFacts,
            deployUser: {
              groups: ["deploy"],
              keys: [],
              copyControlKeys: [copyControlKeyLine(KEY_A, "billing")],
              previewKeys: [],
            },
          },
        },
      ],
    });
    expect(wrongAppIssues).toHaveLength(1);
    expect(wrongAppIssues[0]).toMatch(/another app/i);

    // Step scripts themselves refuse applying/verifying if KEY_BLOB appears on another line of authorized_keys
    const installPlan = planCopyControl({ app: "shop", enabled: true, publicKey: KEY_A });
    const installStep = installPlan.steps[0];
    if (!installStep) throw new Error("expected step");
    const stepSh = copyControlStepScripts(installStep);
    expect(stepSh.check).toContain('grep -F -- "$KEY_BLOB"');
    expect(stepSh.apply).toContain('grep -F -- "$KEY_BLOB"');
    expect(stepSh.verify).toContain('grep -F -- "$KEY_BLOB"');
    await expect(applyApproved(cleanFake, installPlan)).rejects.toThrow(
      /already appears on another line/i,
    );
  });
});
