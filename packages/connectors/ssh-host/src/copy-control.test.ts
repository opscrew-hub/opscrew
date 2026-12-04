import { spawnSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { applyApproved, desiredFor, ed25519PublicKey, provision } from "./__fixtures__/helpers";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import {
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
  renderSerialCopyRollbackScript,
  SerialCopyRollbackResultSchema,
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
const EVIL_IMAGE_SAME_DIGEST = `evil.example.com/bad/app@${PREV_DIGEST}`;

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

/** Creates a fixture copy-server app directory with fake `docker` and `.controllers/start.sh`. */
function setupCopyFixture(
  harness: ShellHarness,
  app = "shop",
  options: {
    containerState?: { running: boolean; status: string; restarts: number };
    stats?: { cpu: string; mem: string };
    presentImages?: readonly string[];
    envImage?: string;
    previousImage?: string;
    includeStartScript?: boolean;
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
  if (options.previousImage !== undefined) {
    harness.write(`${appDir}/.env.previous`, `APP_IMAGE=${options.previousImage}\n`);
  } else {
    harness.write(`${appDir}/.env.previous`, `APP_IMAGE=${PREV_IMAGE}\n`);
  }

  if (options.includeStartScript !== false) {
    harness.write(
      `${appDir}/.controllers/start.sh`,
      `#!/bin/sh
set -eu
printf 'start.sh app=%s rollback_env=%s arg1=%s arg2=%s\\n' ${JSON.stringify(app)} "\${OPSCREW_CONTROLLER_ROLLBACK:-}" "\${1:-}" "\${2:-}" >> '${harness.root}/start.log'
if [ -f '${harness.root}/state/start-fail' ]; then
  echo "simulated start.sh failure" >&2
  exit 7
fi
`,
    );
    chmodSync(harness.native(`${appDir}/.controllers/start.sh`), 0o755);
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
    const scripts = [renderCopyControlScript(), renderSerialCopyRollbackScript()];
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

  it.skipIf(!BASH_AVAILABLE)(
    "executes status, stats, start, stop, and valid rollback matching .env.previous in real POSIX sh",
    () => {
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
          SSH_ORIGINAL_COMMAND: "start",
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

        // 5a. valid rollback with bare sha256:<hex64> matching .env.previous
        const rbBare = runSh(harness, COPY_CONTROL_SCRIPT, ["shop"], {
          SSH_ORIGINAL_COMMAND: `rollback ${PREV_DIGEST}`,
        });
        expect(rbBare.status, rbBare.stderr).toBe(0);
        expect(JSON.parse(rbBare.stdout)).toEqual({
          app: "shop",
          action: "rollback",
          image: PREV_IMAGE,
          digest: PREV_DIGEST,
        });
        expect(harness.read("/start.log")).toContain(
          `start.sh app=shop rollback_env=1 arg1=${PREV_IMAGE} arg2=rollback`,
        );

        // 5b. valid rollback with full <image>@sha256:<hex64> matching .env.previous
        const rbFull = runSh(harness, COPY_CONTROL_SCRIPT, ["shop"], {
          SSH_ORIGINAL_COMMAND: `rollback ${PREV_IMAGE}`,
        });
        expect(rbFull.status, rbFull.stderr).toBe(0);
        expect(JSON.parse(rbFull.stdout)).toEqual({
          app: "shop",
          action: "rollback",
          image: PREV_IMAGE,
          digest: PREV_DIGEST,
        });
      } finally {
        harness.dispose();
      }
    },
  );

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
            label: "extra arg on rollback",
            args: ["shop"],
            cmd: `rollback ${PREV_DIGEST} extra`,
            expectRe: /refused request/,
          },
          {
            label: "missing digest on rollback",
            args: ["shop"],
            cmd: "rollback",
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
            cmd: "rollback `id`",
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
            cmd: "rollback ../billing",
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
            label: "another digest (not .env.previous)",
            args: ["shop"],
            cmd: `rollback ${OTHER_DIGEST}`,
            expectRe: /refused digest-mismatch/,
          },
          {
            label: "another full image (not .env.previous)",
            args: ["shop"],
            cmd: `rollback ${OTHER_IMAGE}`,
            expectRe: /refused digest-mismatch/,
          },
          {
            label: "different repo with same digest",
            args: ["shop"],
            cmd: `rollback ${EVIL_IMAGE_SAME_DIGEST}`,
            expectRe: /refused digest-mismatch/,
          },
          {
            label: "malformed short digest",
            args: ["shop"],
            cmd: "rollback sha256:deadbeef",
            expectRe: /refused digest/,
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

        // Verify start.sh was NEVER executed by any refusal above.
        expect(harness.read("/start.log")).toBeUndefined();
        expect(harness.read("/state/docker-actions.log")).toBeUndefined();

        // Missing local image for rollback & start
        harness.write("/state/present-images", "\n");
        const missingRb = runSh(harness, COPY_CONTROL_SCRIPT, ["shop"], {
          SSH_ORIGINAL_COMMAND: `rollback ${PREV_DIGEST}`,
        });
        expect(missingRb.status).toBe(3);
        expect(missingRb.stderr).toMatch(/refused image-missing/);

        const missingStart = runSh(harness, COPY_CONTROL_SCRIPT, ["shop"], {
          SSH_ORIGINAL_COMMAND: "start",
        });
        expect(missingStart.status).toBe(3);
        expect(missingStart.stderr).toMatch(/refused image-missing/);
      } finally {
        harness.dispose();
      }
    },
  );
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

describe("serial crash-loop rollback across copies (ADR 0042 D7)", () => {
  /** Sets up `app` + fake `ssh` backed by real `opscrew-copy-control` against fake copy state. */
  function setupSerialRollbackFixture(
    harness: ShellHarness,
    options: {
      copies: readonly {
        name: string;
        host: string;
        port: number;
        restarts: number;
        statusExit?: number;
        rollbackExit?: number;
      }[];
      activeCopies?: readonly string[] | undefined;
      upstreamsFail?: boolean;
      localRollbackFail?: boolean;
    },
  ) {
    const helperPath = "/usr/local/sbin/opscrew-serial-copy-rollback";
    harness.write(helperPath, harness.rooted(renderSerialCopyRollbackScript()));
    chmodSync(harness.native(helperPath), 0o755);

    const appDir = "/srv/apps/shop";
    harness.write(`${appDir}/.env`, `APP_IMAGE=${CURR_IMAGE}\n`);
    harness.write(`${appDir}/.env.previous`, `APP_IMAGE=${PREV_IMAGE}\n`);
    harness.write(`${appDir}/.controllers/copy-control.key`, "FAKE-PRIVATE-KEY-FOR-TEST\n");
    harness.write(
      `${appDir}/.controllers/copy-control.known_hosts`,
      "10.200.4.2 ssh-ed25519 AAAA\n",
    );
    harness.write(
      `${appDir}/.controllers/copies.tsv`,
      `${options.copies.map((c) => `${c.name} ${c.host} ${c.port}`).join("\n")}\n`,
    );
    if (options.activeCopies !== undefined) {
      harness.write(`${appDir}/.controllers/active-copies`, `${options.activeCopies.join("\n")}\n`);
    }

    harness.write(
      `${appDir}/.controllers/start.sh`,
      `#!/bin/sh
set -eu
if [ "\${1:-}" = "upstreams" ]; then
  active=$(tr '\\n' ',' < '${harness.posix(`${appDir}/.controllers/active-copies`)}' | sed 's/,$//')
  printf 'upstreams active=%s\\n' "$active" >> '${harness.root}/timeline.log'
  if [ -f '${harness.root}/state/upstreams-fail' ]; then
    echo "upstreams reload failed" >&2
    exit 9
  fi
  exit 0
fi
printf 'local-rollback env=%s image=%s mode=%s\\n' "\${OPSCREW_CONTROLLER_ROLLBACK:-}" "\${1:-}" "\${2:-}" >> '${harness.root}/timeline.log'
if [ -f '${harness.root}/state/local-fail' ]; then
  echo "local rollback failed" >&2
  exit 6
fi
`,
    );
    chmodSync(harness.native(`${appDir}/.controllers/start.sh`), 0o755);

    if (options.upstreamsFail) {
      harness.write("/state/upstreams-fail", "1\n");
    }
    if (options.localRollbackFail) {
      harness.write("/state/local-fail", "1\n");
    }

    // Present image on `app` for `docker image inspect`
    harness.write("/state/present-images", `${CURR_IMAGE}\n${PREV_IMAGE}\n`);
    harness.stub(
      "docker",
      `if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  grep -qxF -- "$3" "$S/present-images"
  exit $?
fi
exit 0`,
    );

    // Store per-copy mock state for fake ssh
    for (const c of options.copies) {
      harness.write(`/state/copy-${c.host}-name`, `${c.name}\n`);
      harness.write(`/state/copy-${c.host}-restarts`, `${c.restarts}\n`);
      if (c.statusExit !== undefined) {
        harness.write(`/state/copy-${c.host}-status-fail`, `${c.statusExit}\n`);
      }
      if (c.rollbackExit !== undefined) {
        harness.write(`/state/copy-${c.host}-fail`, `${c.rollbackExit}\n`);
      }
    }

    // Fake ssh that records exact serial call ordering and enforces -i / BatchMode / StrictHostKeyChecking
    harness.stub(
      "ssh",
      `target=""
cmd=""
key=""
prev=""
for a do
  if [ "$prev" = "-i" ]; then key="$a"; prev=""; continue; fi
  if [ -n "$prev" ]; then prev=""; continue; fi
  case "$a" in
    -i|-p|-o) prev="$a" ;;
    -*) ;;
    *)
      if [ -z "$target" ]; then target="$a"
      elif [ -z "$cmd" ]; then cmd="$a"
      else cmd="$cmd $a"
      fi
      ;;
  esac
done
host="\${target#deploy@}"
name=$(cat "$S/copy-$host-name" 2>/dev/null || echo "$host")
case "$cmd" in
  status)
    printf 'ssh-status copy=%s key=%s\\n' "$name" "$key" >> '${harness.root}/timeline.log'
    if [ -f "$S/copy-$host-status-fail" ]; then
      code=$(cat "$S/copy-$host-status-fail")
      exit "$code"
    fi
    rst=$(cat "$S/copy-$host-restarts" 2>/dev/null || echo 0)
    printf '{"app":"shop","running":true,"status":"running","restarts":%s}\\n' "$rst"
    exit 0
    ;;
  rollback\\ *)
    # Detect concurrency if a lock marker already exists
    if [ -f "$S/copy-in-flight" ]; then
      echo "CONCURRENT_COPY_ROLLBACK_DETECTED" >> '${harness.root}/timeline.log'
      exit 99
    fi
    echo "$name" > "$S/copy-in-flight"
    printf 'ssh-rollback-start copy=%s cmd=%s\\n' "$name" "$cmd" >> '${harness.root}/timeline.log'
    if [ -f "$S/copy-$host-fail" ]; then
      code=$(cat "$S/copy-$host-fail")
      rm -f "$S/copy-in-flight"
      printf 'ssh-rollback-fail copy=%s code=%s\\n' "$name" "$code" >> '${harness.root}/timeline.log'
      exit "$code"
    fi
    rm -f "$S/copy-in-flight"
    printf 'ssh-rollback-done copy=%s\\n' "$name" >> '${harness.root}/timeline.log'
    exit 0
    ;;
  *)
    echo "unexpected ssh command: $cmd" >&2
    exit 2
    ;;
esac`,
    );

    return { helperPath, appDir };
  }

  it.skipIf(!BASH_AVAILABLE)(
    "removes crashing copy from front upstreams first, rolls app locally, then rolls copies serially one at a time",
    () => {
      const harness = new ShellHarness();
      try {
        const { helperPath, appDir } = setupSerialRollbackFixture(harness, {
          copies: [
            { name: "web-2", host: "10.200.4.2", port: 22, restarts: 5 },
            { name: "web-3", host: "10.200.4.3", port: 22, restarts: 0 },
          ],
          activeCopies: ["web-2", "web-3"],
        });

        const res = runSh(harness, helperPath, ["shop", PREV_DIGEST, "3"]);
        expect(res.status, res.stderr).toBe(0);
        const parsed = SerialCopyRollbackResultSchema.parse(JSON.parse(res.stdout));
        expect(parsed).toEqual({
          ok: true,
          app: "shop",
          digest: PREV_DIGEST,
          removedCrashing: ["web-2"],
          rolledCopies: ["web-2", "web-3"],
          failedCopy: null,
          failedExitCode: 0,
          skippedCopies: [],
          reason: null,
        });

        // Verify persisted result file matches stdout
        const saved = harness.read(`${appDir}/.controllers/last-copy-rollback.json`);
        expect(saved).toBeDefined();
        expect(JSON.parse(saved ?? "{}")).toEqual(parsed);

        // Verify exact execution order:
        // 1. status checks -> remove crashing web-2 from upstreams (leaving healthy web-3 serving)
        // 2. local rollback on app with OPSCREW_CONTROLLER_ROLLBACK=1
        // 3. web-2 rollback completes BEFORE web-3 starts (strictly serial)
        // 4. web-2 restored to upstreams after all copies succeed
        const timeline = (harness.read("/timeline.log") ?? "").trim().split("\n");
        expect(timeline).toEqual([
          `ssh-status copy=web-2 key=${harness.posix(`${appDir}/.controllers/copy-control.key`)}`,
          `ssh-status copy=web-3 key=${harness.posix(`${appDir}/.controllers/copy-control.key`)}`,
          "upstreams active=web-3",
          `local-rollback env=1 image=${PREV_IMAGE} mode=rollback`,
          `ssh-rollback-start copy=web-2 cmd=rollback ${PREV_IMAGE}`,
          "ssh-rollback-done copy=web-2",
          `ssh-rollback-start copy=web-3 cmd=rollback ${PREV_IMAGE}`,
          "ssh-rollback-done copy=web-3",
          "upstreams active=web-3,web-2",
        ]);
      } finally {
        harness.dispose();
      }
    },
  );

  it.skipIf(!BASH_AVAILABLE)(
    "stops immediately and records failure when a copy is unreachable or fails, leaving remaining copies untouched",
    () => {
      const harness = new ShellHarness();
      try {
        const { helperPath, appDir } = setupSerialRollbackFixture(harness, {
          copies: [
            { name: "web-2", host: "10.200.4.2", port: 22, restarts: 4, rollbackExit: 255 },
            { name: "web-3", host: "10.200.4.3", port: 22, restarts: 0 },
          ],
          activeCopies: ["web-2", "web-3"],
        });

        const res = runSh(harness, helperPath, ["shop", PREV_IMAGE, "3"]);
        expect(res.status).toBe(4);
        const parsed = SerialCopyRollbackResultSchema.parse(JSON.parse(res.stdout));
        expect(parsed).toEqual({
          ok: false,
          app: "shop",
          digest: PREV_DIGEST,
          removedCrashing: ["web-2"],
          rolledCopies: [],
          failedCopy: "web-2",
          failedExitCode: 255,
          skippedCopies: ["web-3"],
          reason: "copy-rollback-failed",
        });

        // Crashing web-2 stays OUT of active-copies; web-3 was never rolled after web-2 failed.
        expect((harness.read(`${appDir}/.controllers/active-copies`) ?? "").trim()).toBe("web-3");
        const timeline = (harness.read("/timeline.log") ?? "").trim().split("\n");
        expect(timeline).not.toContain(`ssh-rollback-start copy=web-3 cmd=rollback ${PREV_IMAGE}`);
        expect(timeline).toContain("ssh-rollback-fail copy=web-2 code=255");
      } finally {
        harness.dispose();
      }
    },
  );

  it.skipIf(!BASH_AVAILABLE)(
    "stops before touching any copy when local rollback on app fails",
    () => {
      const harness = new ShellHarness();
      try {
        const { helperPath } = setupSerialRollbackFixture(harness, {
          copies: [
            { name: "web-2", host: "10.200.4.2", port: 22, restarts: 0 },
            { name: "web-3", host: "10.200.4.3", port: 22, restarts: 0 },
          ],
          activeCopies: ["web-2", "web-3"],
          localRollbackFail: true,
        });

        const res = runSh(harness, helperPath, ["shop", PREV_DIGEST, "3"]);
        expect(res.status).toBe(4);
        const parsed = SerialCopyRollbackResultSchema.parse(JSON.parse(res.stdout));
        expect(parsed).toEqual({
          ok: false,
          app: "shop",
          digest: PREV_DIGEST,
          removedCrashing: [],
          rolledCopies: [],
          failedCopy: "app",
          failedExitCode: 6,
          skippedCopies: ["web-2", "web-3"],
          reason: "local-rollback-failed",
        });

        const timeline = (harness.read("/timeline.log") ?? "").trim().split("\n");
        expect(timeline.some((line) => line.startsWith("ssh-rollback-"))).toBe(false);
      } finally {
        harness.dispose();
      }
    },
  );

  it.skipIf(!BASH_AVAILABLE)(
    "fails closed before local rollback when active-copies is missing while crashing copies need draining",
    () => {
      const harness = new ShellHarness();
      try {
        const { helperPath, appDir } = setupSerialRollbackFixture(harness, {
          copies: [
            { name: "web-2", host: "10.200.4.2", port: 22, restarts: 5 },
            { name: "web-3", host: "10.200.4.3", port: 22, restarts: 0 },
          ],
          activeCopies: undefined,
        });

        const res = runSh(harness, helperPath, ["shop", PREV_DIGEST, "3"]);
        expect(res.status).toBe(4);
        const parsed = SerialCopyRollbackResultSchema.parse(JSON.parse(res.stdout));
        expect(parsed).toEqual({
          ok: false,
          app: "shop",
          digest: PREV_DIGEST,
          removedCrashing: [],
          rolledCopies: [],
          failedCopy: "upstreams",
          failedExitCode: 3,
          skippedCopies: ["web-2", "web-3"],
          reason: "active-copies-missing",
        });

        expect(
          JSON.parse(harness.read(`${appDir}/.controllers/last-copy-rollback.json`) ?? "{}"),
        ).toEqual(parsed);
        const timeline = (harness.read("/timeline.log") ?? "").trim().split("\n");
        expect(timeline.some((line) => line.startsWith("local-rollback"))).toBe(false);
        expect(timeline.some((line) => line.startsWith("ssh-rollback-"))).toBe(false);
      } finally {
        harness.dispose();
      }
    },
  );

  it.skipIf(!BASH_AVAILABLE)(
    "fails closed before local rollback when start.sh upstreams fails while draining crashing copies",
    () => {
      const harness = new ShellHarness();
      try {
        const { helperPath, appDir } = setupSerialRollbackFixture(harness, {
          copies: [
            { name: "web-2", host: "10.200.4.2", port: 22, restarts: 5 },
            { name: "web-3", host: "10.200.4.3", port: 22, restarts: 0 },
          ],
          activeCopies: ["web-2", "web-3"],
          upstreamsFail: true,
        });

        const res = runSh(harness, helperPath, ["shop", PREV_DIGEST, "3"]);
        expect(res.status).toBe(4);
        const parsed = SerialCopyRollbackResultSchema.parse(JSON.parse(res.stdout));
        expect(parsed).toEqual({
          ok: false,
          app: "shop",
          digest: PREV_DIGEST,
          removedCrashing: [],
          rolledCopies: [],
          failedCopy: "upstreams",
          failedExitCode: 9,
          skippedCopies: ["web-2", "web-3"],
          reason: "upstreams-reload-failed",
        });

        // Original active-copies is restored on drain reload failure and no rollback ran.
        expect((harness.read(`${appDir}/.controllers/active-copies`) ?? "").trim()).toBe(
          "web-2\nweb-3",
        );
        expect(
          JSON.parse(harness.read(`${appDir}/.controllers/last-copy-rollback.json`) ?? "{}"),
        ).toEqual(parsed);
        const timeline = (harness.read("/timeline.log") ?? "").trim().split("\n");
        expect(timeline.some((line) => line.startsWith("local-rollback"))).toBe(false);
        expect(timeline.some((line) => line.startsWith("ssh-rollback-"))).toBe(false);
      } finally {
        harness.dispose();
      }
    },
  );

  it.skipIf(!BASH_AVAILABLE)(
    "refuses before local rollback when a copy is unreachable during status inspection",
    () => {
      const harness = new ShellHarness();
      try {
        const { helperPath, appDir } = setupSerialRollbackFixture(harness, {
          copies: [
            { name: "web-2", host: "10.200.4.2", port: 22, restarts: 0, statusExit: 255 },
            { name: "web-3", host: "10.200.4.3", port: 22, restarts: 0 },
          ],
          activeCopies: ["web-2", "web-3"],
        });

        const res = runSh(harness, helperPath, ["shop", PREV_DIGEST, "3"]);
        expect(res.status).toBe(4);
        const parsed = SerialCopyRollbackResultSchema.parse(JSON.parse(res.stdout));
        expect(parsed).toEqual({
          ok: false,
          app: "shop",
          digest: PREV_DIGEST,
          removedCrashing: [],
          rolledCopies: [],
          failedCopy: "web-2",
          failedExitCode: 255,
          skippedCopies: ["web-2", "web-3"],
          reason: "unreachable",
        });

        expect(
          JSON.parse(harness.read(`${appDir}/.controllers/last-copy-rollback.json`) ?? "{}"),
        ).toEqual(parsed);
        const timeline = (harness.read("/timeline.log") ?? "").trim().split("\n");
        expect(timeline.some((line) => line.startsWith("local-rollback"))).toBe(false);
        expect(timeline.some((line) => line.startsWith("ssh-rollback-"))).toBe(false);
      } finally {
        harness.dispose();
      }
    },
  );
});
