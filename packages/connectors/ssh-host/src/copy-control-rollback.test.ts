// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * Feature 115 (T11501, D2 & D4): `opscrew-copy-control` v8 (`rollback: true`) adds the `rollback
 * <digest>` verb and read-only release/settings status fields to `status` while keeping v5/v6/v7
 * scripts byte-identical when `rollback` is not enabled.
 */
import { spawnSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { ed25519PublicKey } from "./__fixtures__/helpers";
import { ShellHarness } from "./__fixtures__/shell-harness";
import {
  COPY_CONTROL_BUSY_EXIT,
  COPY_CONTROL_GATE_VERSION,
  COPY_CONTROL_ROLLBACK_VERSION,
  COPY_CONTROL_SCRIPT,
  COPY_CONTROL_VERSION,
  COPY_CONTROL_WORKERS_VERSION,
  CopyControlStatusSchema,
  copyControlScriptSha256,
  copyControlStepScripts,
  planCopyControl,
  renderCopyControlScript,
} from "./copy-control";

const SH_AVAILABLE = spawnSync("sh", ["-c", "true"]).error === undefined;

const PREV_DIGEST = `sha256:${"a".repeat(64)}`;
const CURR_DIGEST = `sha256:${"b".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"c".repeat(64)}`;
const PREV_IMAGE = `ghcr.io/acme/shop@${PREV_DIGEST}`;
const CURR_IMAGE = `ghcr.io/acme/shop@${CURR_DIGEST}`;
const OTHER_IMAGE = `ghcr.io/acme/shop@${OTHER_DIGEST}`;
const EVIL_IMAGE_SAME_DIGEST = `evil.example.com/bad/app@${PREV_DIGEST}`;

function expectedSettingsHash(files: Record<string, string>): string {
  const names = ["app.env", "release.db.env", "worker.db.env"];
  const lines: string[] = [];
  for (const name of names) {
    if (files[name] !== undefined) lines.push(`${name}:${sha256Hex(files[name])}`);
  }
  return sha256Hex(`${lines.join("\n")}\n`);
}

function runSh(
  harness: ShellHarness,
  scriptPathInRoot: string,
  args: readonly string[],
  env: Record<string, string | undefined> = {},
): { status: number | null; stdout: string; stderr: string } {
  const fullEnv: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete fullEnv[k];
    else fullEnv[k] = v;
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
    { cwd: join(harness.dir, "work"), encoding: "utf8", env: fullEnv },
  );
  if (res.error) throw res.error;
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function setupRollbackCopyFixture(
  harness: ShellHarness,
  options: {
    app?: string;
    workers?: boolean;
    gate?: boolean;
    envImage?: string;
    prevEnvImage?: string | null;
    release?: Record<string, unknown> | null;
    prevRelease?: Record<string, unknown> | null;
    appEnvContent?: string;
    presentImages?: readonly string[];
    hasStartScript?: boolean;
    startExitCode?: number;
    containerState?: { running: boolean; status: string; restarts: number; image?: string };
  } = {},
) {
  const app = options.app ?? "shop";
  const scriptPath = COPY_CONTROL_SCRIPT;
  harness.write(
    scriptPath,
    harness.rooted(
      renderCopyControlScript({
        workers: options.workers,
        gate: options.gate,
        rollback: true,
      }),
    ),
  );
  chmodSync(harness.native(scriptPath), 0o755);

  const appDir = `/srv/apps/${app}`;
  const appEnv = options.appEnvContent ?? "APP_SECRET=do-not-print-this-secret\n";
  const settingsHash = expectedSettingsHash({ "app.env": appEnv });

  harness.write(`${appDir}/compose.yaml`, "services:\n  app:\n    image: ${APP_IMAGE}\n");
  harness.write(`${appDir}/app.env`, appEnv);
  harness.write(`${appDir}/.env`, `APP_IMAGE=${options.envImage ?? CURR_IMAGE}\n`);
  if (options.prevEnvImage !== null) {
    harness.write(`${appDir}/.env.previous`, `APP_IMAGE=${options.prevEnvImage ?? PREV_IMAGE}\n`);
  }
  if (options.release !== null) {
    const rel = options.release ?? {
      digest: CURR_IMAGE,
      finishedAt: "2026-12-28T10:00:00Z",
      finishedAtMs: 1798452000000,
      outcome: "finished",
      releaseCommandRan: false,
      migrationRecord: null,
      settingsHash,
    };
    harness.write(`${appDir}/.release`, `${JSON.stringify(rel)}\n`);
  }
  if (options.prevRelease !== null) {
    const prev = options.prevRelease ?? {
      digest: PREV_IMAGE,
      finishedAt: "2026-12-28T09:00:00Z",
      finishedAtMs: 1798448400000,
      outcome: "finished",
      releaseCommandRan: false,
      migrationRecord: null,
      settingsHash,
    };
    harness.write(`${appDir}/.release.previous`, `${JSON.stringify(prev)}\n`);
  }
  if (options.hasStartScript !== false) {
    const startPath = `${appDir}/.controllers/start.sh`;
    const exitCode = options.startExitCode ?? 0;
    harness.write(
      startPath,
      [
        "#!/bin/sh",
        `printf 'rb=%s arg1=%s arg2=%s\\n' "\${OPSCREW_CONTROLLER_ROLLBACK:-}" "\${1:-}" "\${2:-}" >> "${harness.posix("/state/start.log")}"`,
        `exit ${exitCode}`,
      ].join("\n") + "\n",
    );
    chmodSync(harness.native(startPath), 0o700);
  }

  const present = options.presentImages ?? [CURR_IMAGE, PREV_IMAGE];
  harness.write("/state/present-images", `${present.join("\n")}\n`);

  const cState = options.containerState ?? {
    running: true,
    status: "running",
    restarts: 4,
    image: CURR_IMAGE,
  };
  if (cState.status !== "missing") {
    harness.write(
      `/state/container-${app}`,
      `${cState.running ? "true" : "false"} ${cState.status} ${cState.restarts} ${cState.image ?? CURR_IMAGE}\n`,
    );
  }

  harness.stub("flock", '[ ! -f "$S/deploying" ]', { log: false });
  harness.stub(
    "docker",
    `case "$1" in
  compose)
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
        if [ -f "$S/container-$proj" ]; then echo "cid-$proj-1"; fi
        exit 0 ;;
      *) exit 0 ;;
    esac ;;
  inspect)
    fmt=""
    cid=""
    for a do
      case "$a" in
        *RestartCount*) fmt=status ;;
        *Config.Image*) fmt=image ;;
      esac
      cid="$a"
    done
    proj="\${cid#cid-}"
    proj="\${proj%-1}"
    if [ -f "$S/container-$proj" ]; then
      line=$(cat "$S/container-$proj")
      if [ "$fmt" = status ]; then
        printf '%s\\n' "$line" | awk '{ print $1 " " $2 " " $3 }'
      else
        printf '%s\\n' "$line" | awk '{ print $1 " " $2 " " $3 " " $4 }'
      fi
      exit 0
    fi
    exit 1 ;;
  image)
    if [ "$2" = inspect ]; then
      grep -qxF -- "$3" "$S/present-images"
      exit $?
    fi
    exit 9 ;;
  *) exit 0 ;;
esac`,
  );
  return { appDir, settingsHash };
}

describe("opscrew-copy-control v8 rollback support (Feature 115 T11501, D2 & D4)", () => {
  it("uses version 8 only when rollback is enabled and leaves v5/v6/v7 scripts unchanged", () => {
    expect(COPY_CONTROL_ROLLBACK_VERSION).toBe(8);
    expect(renderCopyControlScript()).toContain(
      `# opscrew-copy-control version ${COPY_CONTROL_VERSION}`,
    );
    expect(renderCopyControlScript({ workers: true })).toContain(
      `# opscrew-copy-control version ${COPY_CONTROL_WORKERS_VERSION}`,
    );
    expect(renderCopyControlScript({ gate: true })).toContain(
      `# opscrew-copy-control version ${COPY_CONTROL_GATE_VERSION}`,
    );
    for (const opts of [
      { rollback: true },
      { workers: true, rollback: true },
      { gate: true, rollback: true },
      { workers: true, gate: true, rollback: true },
    ]) {
      const script = renderCopyControlScript(opts);
      expect(script).toContain(`# opscrew-copy-control version ${COPY_CONTROL_ROLLBACK_VERSION}`);
      expect(script).not.toMatch(/\beval\b/);
    }
  });

  it("binds rollback: true into planCopyControl host step params and scripts", () => {
    const key = ed25519PublicKey();
    const plan = planCopyControl({
      app: "shop",
      enabled: true,
      publicKey: key,
      rollback: true,
    });
    expect(plan.steps[0]?.params.rollback).toBe(true);
    expect(plan.steps[0]?.params.scriptVersion).toBe(COPY_CONTROL_ROLLBACK_VERSION);
    expect(plan.steps[0]?.params.scriptSha256).toBe(copyControlScriptSha256({ rollback: true }));
    const scripts = copyControlStepScripts(plan.steps[0]!);
    expect(scripts.apply).toContain(copyControlScriptSha256({ rollback: true }));
  });

  describe.skipIf(!SH_AVAILABLE)("POSIX sh execution of status and rollback", () => {
    it("passes POSIX sh -n for all v8 combinations", () => {
      for (const opts of [
        { rollback: true },
        { workers: true, rollback: true },
        { gate: true, rollback: true },
        { workers: true, gate: true, rollback: true },
      ]) {
        const res = spawnSync("sh", ["-n"], {
          input: renderCopyControlScript(opts),
          encoding: "utf8",
        });
        expect(res.status, res.stderr).toBe(0);
      }
    });

    it("reports release, previous image, settingsUnchanged (never printing hash), hasStartScript, and busy in status", () => {
      const harness = new ShellHarness();
      try {
        const { settingsHash } = setupRollbackCopyFixture(harness, { gate: true });
        const res = runSh(harness, COPY_CONTROL_SCRIPT, ["shop"], {
          SSH_ORIGINAL_COMMAND: "status",
        });
        expect(res.status, res.stderr).toBe(0);
        // D4: settings hash is NEVER printed.
        expect(res.stdout).not.toContain(settingsHash);
        expect(res.stderr).not.toContain(settingsHash);
        const parsed = CopyControlStatusSchema.parse(JSON.parse(res.stdout));
        expect(parsed).toMatchObject({
          app: "shop",
          running: true,
          status: "running",
          restarts: 4,
          gate: "open",
          currentDigest: CURR_IMAGE,
          runningDigest: CURR_IMAGE,
          previousDigest: PREV_IMAGE,
          previousImagePresent: true,
          settingsUnchanged: true,
          hasStartScript: true,
          busy: false,
        });

        // Modify app.env on disk -> settingsUnchanged becomes false, still never prints any hash.
        harness.write("/srv/apps/shop/app.env", "APP_SECRET=rotated-secret\n");
        const changed = runSh(harness, COPY_CONTROL_SCRIPT, ["shop"], {
          SSH_ORIGINAL_COMMAND: "status",
        });
        expect(changed.status, changed.stderr).toBe(0);
        expect(changed.stdout).not.toContain(settingsHash);
        expect(CopyControlStatusSchema.parse(JSON.parse(changed.stdout)).settingsUnchanged).toBe(
          false,
        );
      } finally {
        harness.dispose();
      }
    });

    it("executes rollback <digest> only when digest matches .env.previous & .release.previous, image is present, settings match, and no deploy/hold is active", () => {
      const harness = new ShellHarness();
      try {
        setupRollbackCopyFixture(harness);
        const res = runSh(harness, COPY_CONTROL_SCRIPT, ["shop"], {
          SSH_ORIGINAL_COMMAND: `rollback ${PREV_IMAGE}`,
        });
        expect(res.status, res.stderr).toBe(0);
        expect(JSON.parse(res.stdout)).toEqual({
          app: "shop",
          action: "rollback",
          image: PREV_IMAGE,
        });
        expect(harness.read("/state/start.log")).toContain(`rb=1 arg1=${PREV_IMAGE} arg2=rollback`);
      } finally {
        harness.dispose();
      }
    });

    it("refuses another digest, an evil repo with the same digest, a missing image, changed settings, missing start.sh, and a running deploy/hold", () => {
      const cases: Array<{
        name: string;
        setup?: Parameters<typeof setupRollbackCopyFixture>[1];
        mutate?: (h: ShellHarness) => void;
        cmd: string;
        expectExit?: number;
        expectRe: RegExp;
      }> = [
        {
          name: "another digest",
          cmd: `rollback ${OTHER_IMAGE}`,
          expectRe: /refused digest-mismatch/,
        },
        {
          name: "different repository with same sha256",
          cmd: `rollback ${EVIL_IMAGE_SAME_DIGEST}`,
          expectRe: /refused digest-mismatch/,
        },
        {
          name: "missing .env.previous",
          setup: { prevEnvImage: null },
          cmd: `rollback ${PREV_IMAGE}`,
          expectRe: /refused previous-missing/,
        },
        {
          name: "mismatched .release.previous",
          setup: {
            prevRelease: {
              digest: OTHER_IMAGE,
              finishedAt: "2026-12-28T09:00:00Z",
              finishedAtMs: 1798448400000,
              outcome: "finished",
              releaseCommandRan: false,
              migrationRecord: null,
              settingsHash: expectedSettingsHash({
                "app.env": "APP_SECRET=do-not-print-this-secret\n",
              }),
            },
          },
          cmd: `rollback ${PREV_IMAGE}`,
          expectRe: /refused release-mismatch/,
        },
        {
          name: "missing previous image locally",
          setup: { presentImages: [CURR_IMAGE] },
          cmd: `rollback ${PREV_IMAGE}`,
          expectRe: /refused image-missing/,
        },
        {
          name: "changed settings on disk (D4)",
          mutate: (h) => h.write("/srv/apps/shop/app.env", "APP_SECRET=rotated\n"),
          cmd: `rollback ${PREV_IMAGE}`,
          expectRe: /refused settings-changed/,
        },
        {
          name: "missing settingsHash in .release (D4 unknown)",
          setup: {
            release: {
              digest: CURR_IMAGE,
              finishedAt: "2026-12-28T10:00:00Z",
              finishedAtMs: 1798452000000,
              outcome: "finished",
              releaseCommandRan: false,
              migrationRecord: null,
            },
          },
          cmd: `rollback ${PREV_IMAGE}`,
          expectRe: /refused settings-changed/,
        },
        {
          name: "missing .controllers/start.sh",
          setup: { hasStartScript: false },
          cmd: `rollback ${PREV_IMAGE}`,
          expectRe: /refused start-script-missing/,
        },
        {
          name: "running deploy (lock held)",
          mutate: (h) => h.write("/state/deploying", "1"),
          cmd: `rollback ${PREV_IMAGE}`,
          expectExit: COPY_CONTROL_BUSY_EXIT,
          expectRe: /"action":"busy"/,
        },
        {
          name: "active hold (.snapshots/.held)",
          mutate: (h) => h.write("/srv/apps/shop/.snapshots/.held", "restore"),
          cmd: `rollback ${PREV_IMAGE}`,
          expectExit: COPY_CONTROL_BUSY_EXIT,
          expectRe: /"action":"busy"/,
        },
        {
          name: "already running previous release",
          setup: { envImage: PREV_IMAGE },
          cmd: `rollback ${PREV_IMAGE}`,
          expectRe: /refused same-release/,
        },
        {
          name: "invalid digest syntax",
          cmd: "rollback not-a-digest",
          expectRe: /refused image/,
        },
      ];

      for (const tc of cases) {
        const harness = new ShellHarness();
        try {
          setupRollbackCopyFixture(harness, tc.setup);
          tc.mutate?.(harness);
          const res = runSh(harness, COPY_CONTROL_SCRIPT, ["shop"], {
            SSH_ORIGINAL_COMMAND: tc.cmd,
          });
          if (tc.expectExit !== undefined) {
            expect(res.status, tc.name).toBe(tc.expectExit);
          } else {
            expect(res.status, tc.name).not.toBe(0);
          }
          expect(res.stdout + res.stderr, tc.name).toMatch(tc.expectRe);
          expect(harness.exists("/state/start.log"), `${tc.name} must not run start.sh`).toBe(
            false,
          );
        } finally {
          harness.dispose();
        }
      }
    });

    it("allows status and rollback <digest> on a --workers key line while still refusing web start/stop/stats", () => {
      const harness = new ShellHarness();
      try {
        setupRollbackCopyFixture(harness, {
          workers: true,
          containerState: { running: false, status: "missing", restarts: 0 },
        });
        const statusRes = runSh(harness, COPY_CONTROL_SCRIPT, ["shop", "--workers", "mailer"], {
          SSH_ORIGINAL_COMMAND: "status",
        });
        expect(statusRes.status, statusRes.stderr).toBe(0);
        const parsed = CopyControlStatusSchema.parse(JSON.parse(statusRes.stdout));
        expect(parsed.currentDigest).toBe(CURR_IMAGE);
        expect(parsed.previousDigest).toBe(PREV_IMAGE);
        expect(parsed.previousImagePresent).toBe(true);
        expect(parsed.settingsUnchanged).toBe(true);

        const rbRes = runSh(harness, COPY_CONTROL_SCRIPT, ["shop", "--workers", "mailer"], {
          SSH_ORIGINAL_COMMAND: `rollback ${PREV_IMAGE}`,
        });
        expect(rbRes.status, rbRes.stderr).toBe(0);
        expect(harness.read("/state/start.log")).toContain(`rb=1 arg1=${PREV_IMAGE} arg2=rollback`);

        for (const forbidden of [`start ${CURR_IMAGE}`, "stop", "stats"]) {
          const denied = runSh(harness, COPY_CONTROL_SCRIPT, ["shop", "--workers", "mailer"], {
            SSH_ORIGINAL_COMMAND: forbidden,
          });
          expect(denied.status, forbidden).not.toBe(0);
          expect(denied.stderr, forbidden).toMatch(/refused command/);
        }
      } finally {
        harness.dispose();
      }
    });

    it("permits gate-open and gate-close on a --workers key line when gate and rollback are both enabled (B5)", () => {
      const harness = new ShellHarness();
      try {
        setupRollbackCopyFixture(harness, {
          workers: true,
          gate: true,
        });
        const closeRes = runSh(harness, COPY_CONTROL_SCRIPT, ["shop", "--workers", "mailer"], {
          SSH_ORIGINAL_COMMAND: "gate-close",
        });
        expect(closeRes.status, closeRes.stderr).toBe(0);
        expect(JSON.parse(closeRes.stdout)).toEqual({ app: "shop", action: "gate-close" });
        expect(harness.exists("/srv/apps/shop/.controllers/gate/out")).toBe(true);

        const statusClosed = runSh(harness, COPY_CONTROL_SCRIPT, ["shop", "--workers", "mailer"], {
          SSH_ORIGINAL_COMMAND: "status",
        });
        expect(statusClosed.status, statusClosed.stderr).toBe(0);
        expect(CopyControlStatusSchema.parse(JSON.parse(statusClosed.stdout)).gate).toBe("closed");

        const openRes = runSh(harness, COPY_CONTROL_SCRIPT, ["shop", "--workers", "mailer"], {
          SSH_ORIGINAL_COMMAND: "gate-open",
        });
        expect(openRes.status, openRes.stderr).toBe(0);
        expect(JSON.parse(openRes.stdout)).toEqual({ app: "shop", action: "gate-open" });
        expect(harness.exists("/srv/apps/shop/.controllers/gate/out")).toBe(false);

        const badGateArgs = runSh(harness, COPY_CONTROL_SCRIPT, ["shop", "--workers", "mailer"], {
          SSH_ORIGINAL_COMMAND: "gate-close extra",
        });
        expect(badGateArgs.status).not.toBe(0);
        expect(badGateArgs.stderr).toMatch(/refused args/);

        for (const forbidden of [`start ${CURR_IMAGE}`, "stop", "stats"]) {
          const denied = runSh(harness, COPY_CONTROL_SCRIPT, ["shop", "--workers", "mailer"], {
            SSH_ORIGINAL_COMMAND: forbidden,
          });
          expect(denied.status, forbidden).not.toBe(0);
          expect(denied.stderr, forbidden).toMatch(/refused command/);
        }
      } finally {
        harness.dispose();
      }
    });

    it("preserves .controllers/gate/out and reports state=in-place when gate=true and rollback=true without selfStart (B3)", () => {
      const key = ed25519PublicKey();
      const plan = planCopyControl({
        app: "shop",
        enabled: true,
        publicKey: key,
        gate: true,
        rollback: true,
      });
      const step = plan.steps[0];
      if (step === undefined) throw new Error("expected copy-control step");
      const scripts = copyControlStepScripts(step);
      // Must not check or remove $SS_GATE_OUT when gate is enabled.
      expect(scripts.check).not.toContain('"$SS_GATE_OUT"');
      expect(scripts.apply).not.toContain('"$SS_GATE_OUT"');

      const harness = new ShellHarness();
      try {
        harness.write("/home/deploy/.ssh/authorized_keys", "");
        harness.write("/srv/apps/shop/.controllers/gate/out", "");
        harness.stub(
          "getent",
          `echo "deploy:x:1000:1000::${harness.posix("/home/deploy")}:/bin/sh"`,
        );
        harness.stub("systemctl", "exit 1");
        harness.stub(
          "stat",
          'f=""; for a in "$@"; do f="$a"; done; case "$f" in *opscrew-copy-control) echo "0:0:755" ;; *) echo "0:0:600" ;; esac',
        );
        const rewrite = (s: string) =>
          s.replace(
            "SCRIPT_DIR='/usr/local/sbin'",
            `SCRIPT_DIR='${harness.posix("/usr/local/sbin")}'`,
          );

        const applyRes = harness.run(rewrite(scripts.apply));
        expect(applyRes.status, applyRes.stderr).toBe(0);
        // Existing gate/out must be preserved so a gated-out crashing copy stays out of load.
        expect(harness.exists("/srv/apps/shop/.controllers/gate/out")).toBe(true);

        const checkRes = harness.run(rewrite(scripts.check));
        expect(checkRes.status, checkRes.stderr).toBe(0);
        expect(checkRes.stdout).toMatch(/^state=in-place$/m);
        expect(harness.exists("/srv/apps/shop/.controllers/gate/out")).toBe(true);
      } finally {
        harness.dispose();
      }
    });
  });
});
