import { spawnSync } from "node:child_process";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { afterEach, describe, expect, it } from "vitest";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { applyHostPlan } from "./apply";
import {
  CANARY_ACTIONS,
  CanaryRolloutParamsSchema,
  canaryRolloutStepScripts,
  parseKamalProxyList,
  planCanaryRollout,
  readCanaryStatus,
} from "./canary";
import { hostPlanHash } from "./hash";

const DIGEST_A = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
const DIGEST_B = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;

/**
 * Stateful `docker` + `kamal-proxy` shim inside `ShellHarness`, implementing:
 * - `docker compose exec -T app-proxy kamal-proxy list --json|rollout set|enable|disable|remove`
 * - `docker ps -a -q` by Compose's labels, `docker stop|rm <id>` and `docker inspect --format ...`
 * - `docker compose --profile canary ps|rm`, which know no canary once compose.yaml has none
 *   (`$S/no_canary_service`)
 */
const DOCKER_SHIM = `#!/bin/sh
set -eu
echo "docker $*" >> "$S/docker.log"
app=$(cat "$S/app" 2>/dev/null || echo shop)

emit_json() {
  active=$(cat "$S/active_target" 2>/dev/null || echo "shop-app-1:3000")
  r_target=$(cat "$S/rollout_target" 2>/dev/null || echo "")
  r_enabled=$(cat "$S/rollout_enabled" 2>/dev/null || echo "false")
  r_percent=$(cat "$S/rollout_percent" 2>/dev/null || echo "0")
  if [ -n "$r_target" ]; then
    r_targets_json="\\"$r_target\\""
  else
    r_targets_json=""
  fi
  # Its proxy may serve others beside the app (admin paths, the path a load balancer asks).
  other='"targets": ["127.0.0.1:8081"], "rollout": {"enabled": false, "percentage": 0, "targets": []}'
  cat <<JSON
{
  "opscrew-balancer-check": {$other},
  "$app": {
    "hosts": ["shop.example.com"],
    "path_prefixes": ["/"],
    "tls": false,
    "targets": ["$active"],
    "read_targets": [],
    "state": "running",
    "rollout": {
      "enabled": $r_enabled,
      "percentage": $r_percent,
      "allowlist": [],
      "targets": [$r_targets_json],
      "read_targets": []
    }
  },
  "shop-admin-stats": {$other}
}
JSON
}

# docker ps: a container that exited is only listed with -a.
if [ "$1" = "ps" ]; then
  if [ -f "$S/ps_fails" ]; then echo "Cannot connect to the Docker daemon" >&2; exit 1; fi
  case "$*" in *"label=com.docker.compose.project=$app"*"label=com.docker.compose.service=canary"*) ;; *) exit 0 ;; esac
  if [ "$(cat "$S/canary_running" 2>/dev/null || echo true)" = false ]; then
    case " $* " in *" -a "*) ;; *) exit 0 ;; esac
  fi
  cat "$S/canary_cid" 2>/dev/null || true
  exit 0
fi

if [ "$1" = "stop" ] || [ "$1" = "rm" ]; then
  [ "$(cat "$S/canary_cid" 2>/dev/null)" = "$2" ] || { echo "No such container: $2" >&2; exit 1; }
  if [ "$1" = "stop" ]; then echo false > "$S/canary_running"; echo "$2"; exit 0; fi
  [ "$(cat "$S/canary_running" 2>/dev/null)" = false ] || { echo "container is running" >&2; exit 1; }
  rm -f "$S/canary_cid" "$S/canary_running" "$S/canary_image" "$S/canary_restarts"
  echo "removed-canary" >> "$S/actions.log"
  exit 0
fi

if [ "$1" = "inspect" ]; then
  if [ -f "$S/inspect_fails" ]; then echo "Cannot connect to the Docker daemon" >&2; exit 1; fi
  fmt="$3"
  cid="$4"
  [ -f "$S/canary_cid" ] && [ "$(cat "$S/canary_cid")" = "$cid" ] || exit 1
  running=$(cat "$S/canary_running" 2>/dev/null || echo false)
  image=$(cat "$S/canary_image" 2>/dev/null || echo "")
  restarts=$(cat "$S/canary_restarts" 2>/dev/null || echo 0)
  name="/shop-canary-1"
  restarting=$(cat "$S/canary_restarting" 2>/dev/null || echo false)
  health=$(cat "$S/canary_health" 2>/dev/null || echo "")
  started=$(cat "$S/canary_started" 2>/dev/null || echo "2026-12-01T10:00:00.123456789Z")
  case "$fmt" in
    "{{.State.Running}}") echo "$running" ;;
    "{{.Config.Image}}") echo "$image" ;;
    "{{.Name}}") echo "$name" ;;
    "{{.State.Running}}|{{.Config.Image}}|{{.Name}}|{{.State.Restarting}}|{{.RestartCount}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}")
      echo "$running|$image|$name|$restarting|$restarts|$health" ;;
    "{{.State.Running}}|{{.Config.Image}}|{{.RestartCount}}|{{.Name}}|{{.Created}}|{{.State.Restarting}}|{{.State.StartedAt}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}")
      echo "$running|$image|$restarts|$name|2026-12-01T10:00:00.123456789Z|$restarting|$started|$health" ;;
    *) echo "$name" ;;
  esac
  exit 0
fi

if [ "$1" = "compose" ]; then
  shift
  if [ "$1" = "--profile" ]; then
    shift 2
  fi
  sub="$1"; shift
  case "$sub" in
    ps)
      if [ -f "$S/no_canary_service" ]; then echo "no such service: canary" >&2; exit 1; fi
      # As Compose: a container that exited is only listed with -a.
      if [ "$(cat "$S/canary_running" 2>/dev/null || echo true)" = false ] && [ "$1" != "-a" ]; then exit 0; fi
      cat "$S/canary_cid" 2>/dev/null || true
      exit 0
      ;;
    rm)
      if [ -f "$S/no_canary_service" ]; then echo "no such service: canary" >&2; exit 1; fi
      rm -f "$S/canary_cid" "$S/canary_running" "$S/canary_image" "$S/canary_restarts"
      echo "removed-canary" >> "$S/actions.log"
      exit 0
      ;;
    exec)
      [ "$1" = "-T" ] && shift
      svc="$1"; shift
      [ "$svc" = "app-proxy" ] || { echo "unexpected service $svc" >&2; exit 1; }
      [ "$1" = "kamal-proxy" ] || { echo "expected kamal-proxy" >&2; exit 1; }
      shift
      if [ -f "$S/proxy_down" ]; then
        echo "Error: app-proxy is not running" >&2
        exit 1
      fi
      kcmd="$1"; shift
      echo "kamal-proxy $kcmd $*" >> "$S/kamal.log"
      case "$kcmd" in
        list)
          [ "$1" = "--json" ] || { echo "expected list --json" >&2; exit 1; }
          emit_json
          ;;
        rollout)
          rcmd="$1"; shift
          case "$rcmd" in
            set)
              shift # app
              while [ $# -gt 0 ]; do
                if [ "$1" = "--percent" ]; then echo "$2" > "$S/rollout_percent"; shift 2; continue; fi
                shift
              done
              ;;
            enable)
              echo "true" > "$S/rollout_enabled"
              ;;
            disable)
              echo "false" > "$S/rollout_enabled"
              ;;
            remove)
              rm -f "$S/rollout_target"
              echo "false" > "$S/rollout_enabled"
              echo "0" > "$S/rollout_percent"
              ;;
            *)
              echo "unknown rollout cmd $rcmd" >&2
              exit 1
              ;;
          esac
          ;;
        *)
          echo "unknown kamal-proxy cmd $kcmd" >&2
          exit 1
          ;;
      esac
      exit 0
      ;;
  esac
fi
echo "unhandled docker args: $*" >&2
exit 1`;

/**
 * Wraps `ShellHarness` as a `RemoteExec` for `applyHostPlan` and `readCanaryStatus`, checking every
 * shell script with `sh -n` before executing it.
 */
function shellRemote(h: ShellHarness, privilege: "root" | "docker" = "root"): RemoteExec {
  const extractScript = (command: string): string => {
    const match = /^sh -c '([\s\S]*)'$/.exec(command.trim());
    if (match?.[1] !== undefined) return match[1].replaceAll("'\\''", "'");
    const sudoMatch = /^sudo -n sh -c '([\s\S]*)'$/.exec(command.trim());
    if (sudoMatch?.[1] !== undefined) return sudoMatch[1].replaceAll("'\\''", "'");
    return command;
  };
  return {
    host: "127.0.0.1",
    async run(command, options) {
      if (command.includes("# opscrew-host: privilege")) {
        return {
          stdout: `${privilege}\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      let script = extractScript(command);
      const deployWrap =
        /(?:runuser -u deploy -- sh -c|su -s \/bin\/sh deploy -c) '([\s\S]*)'/.exec(script.trim());
      if (deployWrap?.[1] !== undefined) {
        script = deployWrap[1].replaceAll("'\\''", "'");
      }
      const syntax = spawnSync("sh", ["-n"], { input: `${script}\n`, encoding: "utf8" });
      if (syntax.status !== 0) {
        return { stdout: "", stderr: `sh -n failed: ${syntax.stderr}`, exitCode: 2 };
      }
      const res = h.run(script, options?.input);
      return { stdout: res.stdout, stderr: res.stderr, exitCode: res.status ?? 1 };
    },
  };
}

describe("a login that becomes root only through Docker (#784)", () => {
  const ROOT_IMAGE = `caddy:2@sha256:${"d".repeat(64)}`;
  /** Answers the privilege probe with `docker`, then ends every command with `exit 1`. */
  const dockerLogin = () => {
    const calls: {
      command: string;
      input: string | undefined;
      timeoutMs: number | undefined;
    }[] = [];
    const remote: RemoteExec = {
      host: "127.0.0.1",
      run: async (command, options) => {
        if (command.includes("# opscrew-host: privilege")) {
          return { stdout: "docker\n", stderr: "", exitCode: 0 };
        }
        calls.push({ command, input: options?.input, timeoutMs: options?.timeoutMs });
        return { stdout: "", stderr: "", exitCode: 1 };
      },
    };
    return { remote, calls };
  };

  it("reads the status as the deploy user, whose files the canary's are", async () => {
    const { remote, calls } = dockerLogin();
    await expect(readCanaryStatus(remote, "shop", { rootImage: ROOT_IMAGE })).rejects.toThrow();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toMatch(/^docker run --rm -i --privileged .*nsenter/);
    expect(calls[0]?.command).toContain(ROOT_IMAGE);
    expect(calls[0]?.input).toContain("runuser -u deploy -- sh -c");
    // Docker pulls the image first on a server whose edge isn't Caddy.
    expect(calls[0]?.timeoutMs).toBe(180_000);
    const login = dockerLogin();
    await expect(readCanaryStatus(login.remote, "shop", { runAs: "login" })).rejects.toThrow();
    expect(login.calls.map((call) => call.timeoutMs)).toEqual([30_000]);
  });

  it("gets past the privilege check to the server with the image, and not without it", async () => {
    const plan = planCanaryRollout({
      app: "shop",
      server: "app",
      action: "abort",
      image: DIGEST_A,
    });
    const apply = (remote: RemoteExec, rootImage?: string) =>
      applyHostPlan(remote, plan, {
        approvedHash: hostPlanHash(plan),
        command: "opscrew canary abort",
        verifyLogin: async () => true,
        ...(rootImage === undefined ? {} : { rootImage }),
      });
    const without = dockerLogin();
    await expect(apply(without.remote)).rejects.toThrow(/given no image to run/);
    const given = dockerLogin();
    await expect(apply(given.remote, ROOT_IMAGE)).rejects.not.toThrow(/given no image to run/);
    expect(given.calls[0]?.command).toContain(ROOT_IMAGE);
    expect(given.calls[0]?.timeoutMs).toBe(180_000);
  });

  it("changes a second app's canary as its login, with no root command", async () => {
    const { remote, calls } = dockerLogin();
    const plan = planCanaryRollout({
      app: "shop",
      server: "app",
      action: "abort",
      image: DIGEST_A,
      runAs: "login",
    });
    await expect(
      applyHostPlan(remote, plan, {
        approvedHash: hostPlanHash(plan),
        command: "opscrew canary abort",
        verifyLogin: async () => true,
      }),
    ).rejects.toThrow();
    expect(calls.length).toBeGreaterThan(0);
    for (const { command } of calls) expect(command).not.toMatch(/--privileged|sudo|runuser/);
  });
});

describe("canary rollout host plans & JSON parsing (058)", () => {
  it("supports only set, promote, and abort host actions (start runs via the deploy workflow)", () => {
    expect(CANARY_ACTIONS).toEqual(["set", "promote", "abort"]);
    expect(
      CanaryRolloutParamsSchema.safeParse({
        app: "shop",
        server: "app",
        action: "start",
        percent: 10,
      }).success,
    ).toBe(false);
    expect(
      CanaryRolloutParamsSchema.safeParse({
        app: "shop",
        server: "app",
        action: "set",
      }).success,
    ).toBe(false);
  });

  it("binds server name into params so each copy server gets a distinct plan hash, with purpose canary", () => {
    const onApp = planCanaryRollout({
      app: "shop",
      server: "app",
      action: "set",
      percent: 25,
      image: DIGEST_A,
      port: 3000,
    });
    const onCopy = planCanaryRollout({
      app: "shop",
      server: "web-2",
      action: "set",
      percent: 25,
      image: DIGEST_A,
      port: 3000,
    });
    expect(onApp.purpose).toBe("canary");
    expect(onCopy.purpose).toBe("canary");
    expect(onApp.steps[0]?.params.server).toBe("app");
    expect(onCopy.steps[0]?.params.server).toBe("web-2");
    expect(hostPlanHash(onApp)).not.toBe(hostPlanHash(onCopy));
  });

  it("uses app-proxy kamal-proxy, requires no secrets, and uses a waiting flock (-w) on abort", () => {
    for (const action of CANARY_ACTIONS) {
      const plan = planCanaryRollout({
        app: "shop",
        server: "app",
        action,
        ...(action === "set" ? { percent: 50 } : {}),
        image: DIGEST_A,
      });
      const step = plan.steps[0];
      expect(step).toBeDefined();
      if (!step) continue;
      const scripts = canaryRolloutStepScripts(step);
      expect(scripts.secrets).toBeUndefined();
      for (const body of [scripts.check, scripts.apply, scripts.verify]) {
        expect(body).toContain("docker compose exec -T app-proxy kamal-proxy");
        expect(body).not.toContain("shop-kamal-proxy");
        expect(body).not.toContain("kamal-proxy list 2>/dev/null || true");
      }
      if (action === "abort") {
        expect(scripts.apply).toContain("take_abort_lock");
        expect(scripts.apply).toContain("flock -w 60 7");
      } else {
        expect(scripts.apply).toContain("take_deploy_lock");
      }
    }
  });

  it("names the canary's image in every plan and its hash (#605)", () => {
    const base = { app: "shop", server: "app", port: 3000 };
    const planFor = (action: "set" | "abort", image: string) =>
      planCanaryRollout({ ...base, action, image, ...(action === "set" ? { percent: 25 } : {}) });
    for (const action of ["set", "abort"] as const) {
      const a = planFor(action, DIGEST_A);
      expect(a.steps[0]?.params.image).toBe(DIGEST_A);
      expect(a.steps[0]?.title).toContain(DIGEST_A);
      expect(hostPlanHash(a)).not.toBe(hostPlanHash(planFor(action, DIGEST_B)));
      // No plan without the image: one made before this version is refused.
      expect(
        CanaryRolloutParamsSchema.safeParse({ ...base, action, percent: 25 }).success,
        action,
      ).toBe(false);
      expect(
        CanaryRolloutParamsSchema.safeParse({
          ...base,
          action,
          percent: 25,
          image: "ghcr.io/acme/shop:latest",
        }).success,
        action,
      ).toBe(false);
    }
    // Only an abort goes on without knowing the image, and its plan says so.
    expect(planFor("abort", "unknown").steps[0]?.title).toContain("unknown image");
    expect(planFor("abort", "none").steps[0]?.title).toContain("no canary");
    for (const action of ["set", "promote"] as const) {
      for (const image of ["unknown", "none"]) {
        expect(
          CanaryRolloutParamsSchema.safeParse({ ...base, action, percent: 25, image }).success,
        ).toBe(false);
      }
    }
  });

  it("drains up to a PHP runtime's longest request timeout (3600 s), and no longer (083)", () => {
    const params = { app: "shop", server: "app", action: "abort" as const, image: DIGEST_A };
    expect(CanaryRolloutParamsSchema.safeParse({ ...params, drainSeconds: 3600 }).success).toBe(
      true,
    );
    expect(CanaryRolloutParamsSchema.safeParse({ ...params, drainSeconds: 3601 }).success).toBe(
      false,
    );
    const step = planCanaryRollout({ ...params, drainSeconds: 900 }).steps[0];
    expect(step?.params.drainSeconds).toBe(900);
  });

  it("gives promote and abort a timeout longer than their drain, a minute more (083)", () => {
    const timeout = (action: "promote" | "abort", drainSeconds: number) => {
      const step = planCanaryRollout({
        app: "shop",
        server: "app",
        action,
        drainSeconds,
        image: DIGEST_A,
      }).steps[0];
      if (step === undefined) throw new Error("no step");
      return canaryRolloutStepScripts(step).timeoutMs;
    };
    // The short drains keep their own timeouts.
    expect(timeout("promote", 30)).toBe(3 * 60_000);
    expect(timeout("abort", 30)).toBe(2 * 60_000);
    // A PHP app's long request timeout drains longer than either.
    expect(timeout("promote", 3600)).toBe(3600_000 + 60_000);
    expect(timeout("abort", 900)).toBe(900_000 + 60_000);
  });

  it("parses kamal-proxy list --json with zod and fails plainly on bad output", () => {
    const parsed = parseKamalProxyList(
      JSON.stringify({
        shop: {
          hosts: ["shop.example.com"],
          path_prefixes: ["/"],
          tls: false,
          targets: ["shop-app-1:3000"],
          read_targets: [],
          state: "running",
          rollout: {
            enabled: true,
            percentage: 25,
            allowlist: [],
            targets: ["shop-canary-1:3000"],
            read_targets: [],
          },
        },
      }),
    );
    expect(parsed.shop?.rollout.enabled).toBe(true);
    expect(parsed.shop?.rollout.percentage).toBe(25);
    expect(parsed.shop?.rollout.targets).toEqual(["shop-canary-1:3000"]);

    expect(() => parseKamalProxyList("")).toThrow(OpsCrewError);
    expect(() => parseKamalProxyList("not-json")).toThrow(OpsCrewError);
    expect(() =>
      parseKamalProxyList(JSON.stringify({ shop: { rollout: { enabled: "yes" } } })),
    ).toThrow(OpsCrewError);
  });
});

describe.skipIf(!BASH_AVAILABLE)(
  "canary-rollout real scripts via applyHostPlan and kamal-proxy shim",
  { timeout: 60_000 },
  () => {
    let h: ShellHarness;
    const setup = (withRunningCanary = false) => {
      h = new ShellHarness();
      h.stub("docker", DOCKER_SHIM);
      h.stub("flock", '#!/bin/sh\necho "flock $*" >> "$S/flock.log"\nexit 0');
      h.write("/srv/apps/shop/compose.yaml", "name: shop\nservices: {}\n");
      if (withRunningCanary) {
        h.write("/state/canary_cid", "cid-canary-1");
        h.write("/state/canary_running", "true");
        h.write("/state/canary_image", DIGEST_A);
        h.write("/state/canary_restarts", "0");
        h.write("/state/rollout_target", "shop-canary-1:3000");
        h.write("/state/rollout_enabled", "true");
        h.write("/state/rollout_percent", "10");
      }
      return h;
    };
    afterEach(() => h?.dispose());

    it("runs set -> set -> abort end-to-end and keeps host.json bounded to one canary entry per app", async () => {
      const harness = setup(true);
      const remote = shellRemote(harness, "root");

      // 1. Read status
      const initial = await readCanaryStatus(remote, "shop");
      expect(initial).toEqual({
        app: "shop",
        canaryRunning: true,
        canaryImage: DIGEST_A,
        canaryRestarts: 0,
        // Since its last start, by the server's clock.
        canaryUpSeconds: expect.any(Number),
        canaryContainer: "shop-canary-1",
        canaryCreatedAt: "2026-12-01T10:00:00.123Z",
        activeTargets: ["shop-app-1:3000"],
        rolloutEnabled: true,
        rolloutPercentage: 10,
        rolloutTargets: ["shop-canary-1:3000"],
      });

      // 2. First set -> 25%
      const set25 = planCanaryRollout({
        app: "shop",
        server: "app",
        action: "set",
        percent: 25,
        image: DIGEST_A,
        port: 3000,
      });
      await applyHostPlan(remote, set25, {
        approvedHash: hostPlanHash(set25),
        command: "opscrew canary set",
        verifyLogin: async () => true,
      });
      expect((await readCanaryStatus(remote, "shop")).rolloutPercentage).toBe(25);

      // 3. Second set -> 50%
      const set50 = planCanaryRollout({
        app: "shop",
        server: "app",
        action: "set",
        percent: 50,
        image: DIGEST_A,
        port: 3000,
      });
      await applyHostPlan(remote, set50, {
        approvedHash: hostPlanHash(set50),
        command: "opscrew canary set",
        verifyLogin: async () => true,
      });
      expect((await readCanaryStatus(remote, "shop")).rolloutPercentage).toBe(50);

      // 4. Abort uses waiting flock (-w 60 7) and clears rollout + canary container
      const abortPlan = planCanaryRollout({
        app: "shop",
        server: "app",
        action: "abort",
        image: DIGEST_A,
        port: 3000,
      });
      const abortRes = await applyHostPlan(remote, abortPlan, {
        approvedHash: hostPlanHash(abortPlan),
        command: "opscrew canary abort",
        verifyLogin: async () => true,
      });
      expect(abortRes.applied).toEqual(["canary-rollout"]);
      expect(harness.read("/state/flock.log")).toContain("flock -w 60 7");

      const afterAbort = await readCanaryStatus(remote, "shop");
      expect(afterAbort.canaryRunning).toBe(false);
      expect(afterAbort.rolloutEnabled).toBe(false);
      expect(afterAbort.rolloutTargets).toEqual([]);

      // host.json stays bounded to ONE canary entry for `shop` (replaced in place across set/set/abort)
      const hostRecord = JSON.parse(harness.read("/etc/opscrew/host.json") ?? "{}") as {
        changes?: Array<{ step: string; purpose: string; previous: Record<string, unknown> }>;
      };
      const canaryChanges = (hostRecord.changes ?? []).filter((c) => c.purpose === "canary");
      expect(canaryChanges).toHaveLength(1);
      expect(canaryChanges[0]).toMatchObject({
        step: "canary-rollout",
        purpose: "canary",
        previous: { app: "shop", action: "abort" },
      });
    });

    it("changes the share of an app named as the list names a rollout (126, finding 49)", async () => {
      const harness = setup(true);
      harness.write("/state/app", "rollout");
      harness.write("/srv/apps/rollout/compose.yaml", "name: rollout\nservices: {}\n");
      const remote = shellRemote(harness, "root");
      const change = async (step: { action: "set"; percent: number } | { action: "abort" }) => {
        const plan = planCanaryRollout({
          app: "rollout",
          server: "app",
          image: DIGEST_A,
          port: 3000,
          ...step,
        });
        await applyHostPlan(remote, plan, {
          approvedHash: hostPlanHash(plan),
          command: `opscrew canary ${step.action}`,
          verifyLogin: async () => true,
        });
        return readCanaryStatus(remote, "rollout");
      };
      expect(await change({ action: "set", percent: 25 })).toMatchObject({ rolloutPercentage: 25 });
      expect(await change({ action: "abort" })).toMatchObject({
        canaryRunning: false,
        rolloutEnabled: false,
        rolloutTargets: [],
      });
    });

    it("refuses abort when the canary container is already the active target serving live traffic", async () => {
      const harness = setup(true);
      harness.write("/state/active_target", "shop-canary-1:3000");
      const remote = shellRemote(harness, "root");
      const abortPlan = planCanaryRollout({
        app: "shop",
        server: "app",
        action: "abort",
        image: DIGEST_A,
        port: 3000,
      });
      await expect(
        applyHostPlan(remote, abortPlan, {
          approvedHash: hostPlanHash(abortPlan),
          command: "opscrew canary abort",
          verifyLogin: async () => true,
        }),
      ).rejects.toThrow(/already the active target/);
      expect(harness.exists("/state/canary_cid")).toBe(true);
    });

    it("clears rollout and removes canary container on promote when image matches, and refuses when digest changed", async () => {
      const harness = setup(true);
      const remote = shellRemote(harness, "root");

      // Promote plan binds the image digest into the SHA-256 hash.
      const planA = planCanaryRollout({
        app: "shop",
        server: "app",
        action: "promote",
        image: DIGEST_A,
        port: 3000,
      });
      const planB = planCanaryRollout({
        app: "shop",
        server: "app",
        action: "promote",
        image: DIGEST_B,
        port: 3000,
      });
      expect(hostPlanHash(planA)).not.toBe(hostPlanHash(planB));
      expect(planA.steps[0]?.title).toContain(DIGEST_A);

      // Approving planB while DIGEST_A is running must refuse without touching the canary.
      await expect(
        applyHostPlan(remote, planB, {
          approvedHash: hostPlanHash(planB),
          command: "opscrew canary promote",
          verifyLogin: async () => true,
        }),
      ).rejects.toThrow(/not the approved promote image/);
      expect(harness.exists("/state/canary_cid")).toBe(true);

      // Approving planA (matching DIGEST_A) clears rollout and keeps primary active target serving.
      const res = await applyHostPlan(remote, planA, {
        approvedHash: hostPlanHash(planA),
        command: "opscrew canary promote",
        verifyLogin: async () => true,
      });
      expect(res.applied).toEqual(["canary-rollout"]);
      const after = await readCanaryStatus(remote, "shop");
      expect(after.activeTargets).toEqual(["shop-app-1:3000"]);
      expect(after.rolloutEnabled).toBe(false);
      expect(after.rolloutTargets).toEqual([]);
      expect(after.canaryRunning).toBe(false);
    });

    const planOf = (action: "set" | "abort" | "promote", image: string, percent = 50) =>
      planCanaryRollout({
        app: "shop",
        server: "app",
        action,
        image,
        ...(action === "set" ? { percent } : {}),
        port: 3000,
      });
    const applyPlan = (harness: ShellHarness, plan: ReturnType<typeof planOf>) =>
      applyHostPlan(shellRemote(harness, "root"), plan, {
        approvedHash: hostPlanHash(plan),
        command: "opscrew canary",
        verifyLogin: async () => true,
      });
    /** The kamal-proxy calls that change something. */
    const changes = (harness: ShellHarness) =>
      (harness.read("/state/kamal.log") ?? "").split("\n").filter((l) => l.includes("rollout"));

    it("refuses set and abort when another canary runs than the approved one (#605)", async () => {
      const harness = setup(true);
      // The split is already at 10%: another image is still not the approved one.
      for (const plan of [
        planOf("set", DIGEST_B),
        planOf("set", DIGEST_B, 10),
        planOf("abort", DIGEST_B),
      ]) {
        await expect(applyPlan(harness, plan)).rejects.toThrow(
          /not the approved (set|abort) image/,
        );
      }
      expect(changes(harness)).toEqual([]);
      expect(harness.exists("/state/canary_cid")).toBe(true);
      expect((await readCanaryStatus(shellRemote(harness), "shop")).rolloutPercentage).toBe(10);
    });

    it("compares digests: a tag that may have moved is never the approved image (#605)", async () => {
      const harness = setup(true);
      harness.write("/state/canary_image", "ghcr.io/acme/shop:latest");
      await expect(applyPlan(harness, planOf("set", DIGEST_A))).rejects.toThrow(/not the approved/);
      await expect(applyPlan(harness, planOf("abort", DIGEST_A))).rejects.toThrow(
        /not the approved/,
      );
      // An image that can't be read is not taken for the approved one either.
      harness.write("/state/canary_image", "");
      await expect(applyPlan(harness, planOf("abort", DIGEST_A))).rejects.toThrow(
        /could not read the image/i,
      );
      expect(changes(harness)).toEqual([]);
      // The same digest under a tagged name is the same image.
      harness.write("/state/canary_image", DIGEST_A.replace("@", ":v2@"));
      await applyPlan(harness, planOf("set", DIGEST_A));
      expect((await readCanaryStatus(shellRemote(harness), "shop")).rolloutPercentage).toBe(50);
    });

    it("refuses set on a server whose canary is gone, and counts an abort there as done (#605)", async () => {
      const harness = setup(false);
      await expect(applyPlan(harness, planOf("set", DIGEST_A))).rejects.toThrow(/No canary/);
      for (const image of [DIGEST_A, "none", "unknown"]) {
        const res = await applyPlan(harness, planOf("abort", image));
        expect(res.applied, image).toEqual([]);
      }
      expect(changes(harness)).toEqual([]);
      // The split without its canary is still taken away.
      harness.write("/state/rollout_target", "shop-canary-1:3000");
      harness.write("/state/rollout_enabled", "true");
      expect((await applyPlan(harness, planOf("abort", DIGEST_A))).applied).toEqual([
        "canary-rollout",
      ]);
      expect(harness.exists("/state/rollout_target")).toBe(false);
    });

    it("refuses an abort planned without a canary once one runs, and aborts an unknown one (#605)", async () => {
      const harness = setup(true);
      await expect(applyPlan(harness, planOf("abort", "none"))).rejects.toThrow(
        /where the approved plan found none/,
      );
      expect(changes(harness)).toEqual([]);
      harness.write("/state/canary_image", "");
      expect((await applyPlan(harness, planOf("abort", "unknown"))).applied).toEqual([
        "canary-rollout",
      ]);
      expect(harness.exists("/state/canary_cid")).toBe(false);
    });

    const RELEASE = `ghcr.io/acme/shop@sha256:${"c".repeat(64)}`;
    const releaseRecord = (at: string) => `{"digest":"${RELEASE}","finishedAt":"${at}"}\n`;
    const promotable = () => {
      const harness = setup(true);
      harness.write("/srv/apps/shop/.env", `APP_IMAGE=${RELEASE}\n`);
      harness.write("/srv/apps/shop/.release", releaseRecord("2026-12-24T10:00:00Z"));
      return harness;
    };

    it("counts a server where the same image was already promoted as done (#605)", async () => {
      const harness = promotable();
      expect(await readCanaryStatus(shellRemote(harness), "shop")).toMatchObject({
        releaseImage: RELEASE,
        canaryImage: DIGEST_A,
      });
      expect((await applyPlan(harness, planOf("promote", DIGEST_A))).applied).toEqual([
        "canary-rollout",
      ]);
      expect(await readCanaryStatus(shellRemote(harness), "shop")).toMatchObject({
        canaryImage: null,
        promotedImage: DIGEST_A,
      });
      // The repeat finds it done; another image was never promoted there.
      expect((await applyPlan(harness, planOf("promote", DIGEST_A))).applied).toEqual([]);
      await expect(applyPlan(harness, planOf("promote", DIGEST_B))).rejects.toThrow(
        /No canary container was found.*was not promoted/,
      );
      // A server that runs the image as its release is done too.
      harness.write("/srv/apps/shop/.env", `APP_IMAGE=${DIGEST_B}\n`);
      expect((await applyPlan(harness, planOf("promote", DIGEST_B))).applied).toEqual([]);
    });

    it("forgets a promotion once a later release finished or the canary was aborted (#605)", async () => {
      const harness = promotable();
      await applyPlan(harness, planOf("promote", DIGEST_A));
      // A failed deploy that was taken back leaves the same record: still to be finished.
      harness.write("/srv/apps/shop/.release", releaseRecord("2026-12-24T10:00:00Z"));
      expect((await readCanaryStatus(shellRemote(harness), "shop")).promotedImage).toBe(DIGEST_A);
      // The same image deployed again since, as a rollback after the promotion does.
      harness.write("/srv/apps/shop/.release", releaseRecord("2026-12-25T10:00:00Z"));
      expect((await readCanaryStatus(shellRemote(harness), "shop")).promotedImage).toBeUndefined();
      await expect(applyPlan(harness, planOf("promote", DIGEST_A))).rejects.toThrow(/No canary/);

      harness.write("/srv/apps/shop/.release", releaseRecord("2026-12-24T10:00:00Z"));
      await applyPlan(harness, planOf("abort", "none"));
      expect((await readCanaryStatus(shellRemote(harness), "shop")).promotedImage).toBeUndefined();
      expect(harness.exists("/srv/apps/shop/.canary.promoted")).toBe(false);
    });

    it("reads and aborts a canary whose container exited (#605)", async () => {
      const harness = setup(true);
      harness.write("/state/canary_running", "false");
      const status = await readCanaryStatus(shellRemote(harness), "shop");
      expect(status).toMatchObject({ canaryRunning: false, canaryImage: DIGEST_A });
      await expect(applyPlan(harness, planOf("abort", DIGEST_B))).rejects.toThrow(
        /not the approved abort image/,
      );
      await applyPlan(harness, planOf("abort", DIGEST_A));
      expect(harness.exists("/state/canary_cid")).toBe(false);
    });

    it("finds the canary when compose.yaml has no canary service any more (#611, finding 1)", async () => {
      const harness = promotable();
      harness.write("/state/no_canary_service", "1");
      expect(await readCanaryStatus(shellRemote(harness), "shop")).toMatchObject({
        canaryRunning: true,
        canaryImage: DIGEST_A,
        canaryContainer: "shop-canary-1",
      });
      // An approval for another image doesn't reach it, nor does one planned without a canary.
      for (const plan of [
        planOf("set", DIGEST_B),
        planOf("promote", DIGEST_B),
        planOf("abort", DIGEST_B),
        planOf("abort", "none"),
      ]) {
        await expect(applyPlan(harness, plan)).rejects.toThrow(
          /not the approved|where the approved plan found none/,
        );
      }
      expect(changes(harness)).toEqual([]);
      expect(harness.exists("/state/canary_cid")).toBe(true);
      // Its own approval takes it away.
      expect((await applyPlan(harness, planOf("abort", DIGEST_A))).applied).toEqual([
        "canary-rollout",
      ]);
      expect(harness.exists("/state/canary_cid")).toBe(false);
    });

    it("never takes a failed look for a server without a canary (#611, finding 1)", async () => {
      for (const failure of ["ps_fails", "inspect_fails"]) {
        const harness = promotable();
        harness.write(`/state/${failure}`, "1");
        await expect(readCanaryStatus(shellRemote(harness), "shop")).rejects.toThrow(
          /Docker could not say/,
        );
        for (const plan of [
          planOf("set", DIGEST_A),
          planOf("promote", DIGEST_A),
          planOf("abort", DIGEST_A),
          planOf("abort", "none"),
          planOf("abort", "unknown"),
        ]) {
          await expect(applyPlan(harness, plan), failure).rejects.toThrow(/Docker could not say/);
        }
        expect(changes(harness), failure).toEqual([]);
        expect(harness.exists("/state/canary_cid"), failure).toBe(true);
        harness.dispose();
      }
    });

    it("refuses to promote or raise a canary that stopped since its plan (#611, findings 2 and 5)", async () => {
      const harness = promotable();
      harness.write("/state/canary_running", "false");
      // The split is at 10% already: a stopped canary is no canary at 10% either.
      for (const plan of [
        planOf("promote", DIGEST_A),
        planOf("set", DIGEST_A),
        planOf("set", DIGEST_A, 10),
      ]) {
        await expect(applyPlan(harness, plan)).rejects.toThrow(/is stopped/);
      }
      expect(changes(harness)).toEqual([]);
      expect(harness.exists("/srv/apps/shop/.canary.promoted")).toBe(false);
      // Its promotion had begun: the container was stopped and not removed.
      harness.write("/state/canary_running", "true");
      await applyPlan(harness, planOf("promote", DIGEST_A));
      harness.write("/state/canary_cid", "cid-canary-1");
      harness.write("/state/canary_running", "false");
      harness.write("/state/canary_image", DIGEST_A);
      expect((await applyPlan(harness, planOf("promote", DIGEST_A))).applied).toEqual([
        "canary-rollout",
      ]);
      expect(harness.exists("/state/canary_cid")).toBe(false);
    });

    /** As planOf, for a canary that had restarted `restarts` times when the plan was made. */
    const seen = (action: "set" | "promote", restarts: number, percent = 50) =>
      planCanaryRollout({
        app: "shop",
        server: "app",
        action,
        image: DIGEST_A,
        ...(action === "set" ? { percent } : {}),
        restarts,
      });

    it.each([
      [
        "Docker is restarting it",
        { canary_restarting: "true", canary_restarts: "7" },
        /7 restarts/,
      ],
      ["it restarted since the plan", { canary_restarts: "3" }, /restarted since its plan/],
      ["its health check fails", { canary_health: "unhealthy" }, /unhealthy/],
    ])(
      "refuses to promote or raise a canary when %s (#611, finding 15)",
      async (_, state, said) => {
        const harness = promotable();
        for (const [file, text] of Object.entries(state)) harness.write(`/state/${file}`, text);
        for (const action of ["promote", "set"] as const) {
          const refused = applyPlan(harness, seen(action, 2));
          await expect(refused).rejects.toThrow(said);
          await expect(refused).rejects.toThrow(/docker logs --tail 100 shop-canary-1/);
          await expect(refused).rejects.toThrow(/opscrew canary abort/);
        }
        expect(changes(harness)).toEqual([]);
        expect(harness.exists("/srv/apps/shop/.canary.promoted")).toBe(false);
      },
    );

    it.each([
      ["restarting", { canary_restarting: "true", canary_restarts: "7" }],
      ["stopped", { canary_running: "false" }],
    ])("lowers the share of a %s canary, and aborts it (#611, finding 15)", async (_, state) => {
      const harness = promotable();
      for (const [file, text] of Object.entries(state)) harness.write(`/state/${file}`, text);
      expect((await applyPlan(harness, planOf("set", DIGEST_A, 5))).applied).toEqual([
        "canary-rollout",
      ]);
      expect(harness.read("/state/rollout_percent")?.trim()).toBe("5");
      await applyPlan(harness, planOf("abort", DIGEST_A));
      expect(harness.exists("/state/canary_cid")).toBe(false);
    });

    it("promotes a canary that has not restarted since its plan (#611, finding 15)", async () => {
      const harness = promotable();
      harness.write("/state/canary_restarts", "2");
      harness.write("/state/canary_health", "healthy");
      const plan = seen("promote", 2);
      expect(plan.steps[0]?.title).toContain("restarted 2 times");
      expect(hostPlanHash(plan)).not.toBe(hostPlanHash(seen("promote", 1)));
      expect((await applyPlan(harness, plan)).applied).toEqual(["canary-rollout"]);
    });

    it("reads whether the canary restarts, since when it runs and its health (#611, finding 15)", async () => {
      const harness = promotable();
      harness.write("/state/canary_restarting", "true");
      harness.write("/state/canary_restarts", "7");
      harness.write("/state/canary_health", "unhealthy");
      const status = await readCanaryStatus(shellRemote(harness), "shop");
      expect(status).toMatchObject({
        canaryRunning: true,
        canaryRestarting: true,
        canaryRestarts: 7,
        canaryHealth: "unhealthy",
      });
      harness.write("/state/canary_restarting", "false");
      harness.write("/state/canary_started", new Date(Date.now() - 600_000).toISOString());
      const steady = await readCanaryStatus(shellRemote(harness), "shop");
      expect(steady.canaryRestarting).toBeUndefined();
      expect(steady.canaryUpSeconds).toBeGreaterThanOrEqual(595);
      expect(steady.canaryUpSeconds).toBeLessThan(700);
    });

    it("has nothing to abort once the promoted release finished (#611, finding 7)", async () => {
      const harness = promotable();
      await applyPlan(harness, planOf("promote", DIGEST_A));
      harness.write("/srv/apps/shop/.env", `APP_IMAGE=${DIGEST_A}\n`);
      harness.write("/srv/apps/shop/.release", releaseRecord("2026-12-25T10:00:00Z"));
      expect((await applyPlan(harness, planOf("abort", "none"))).applied).toEqual([]);
    });

    it("names the server it couldn't read (#611)", async () => {
      const harness = setup(false);
      harness.write("/state/proxy_down", "1");
      await expect(
        readCanaryStatus(shellRemote(harness), "shop", { server: "web-2" }),
      ).rejects.toThrow(/on server web-2/);
    });

    it("refuses canary set while a deploy holds .start.lock", async () => {
      const harness = setup(true);
      harness.stub("flock", "#!/bin/sh\nexit 1");
      const remote = shellRemote(harness, "root");
      const setPlan = planCanaryRollout({
        app: "shop",
        server: "app",
        action: "set",
        percent: 50,
        image: DIGEST_A,
        port: 3000,
      });
      await expect(
        applyHostPlan(remote, setPlan, {
          approvedHash: hostPlanHash(setPlan),
          command: "opscrew canary set",
          verifyLogin: async () => true,
        }),
      ).rejects.toThrow(/deploy is currently running/);
    });

    it("fails plainly in readCanaryStatus when app-proxy cannot be read (no || true)", async () => {
      const harness = setup(false);
      harness.write("/state/proxy_down", "1");
      const remote = shellRemote(harness, "root");
      await expect(readCanaryStatus(remote, "shop")).rejects.toThrow(/app-proxy/);
    });

    it("says how to start app-proxy when an abort can't reach it (#611)", async () => {
      const harness = setup();
      harness.write("/state/proxy_down", "1");
      const remote = shellRemote(harness, "root");
      const plan = planCanaryRollout({
        app: "shop",
        server: "app",
        action: "abort",
        image: "unknown",
      });
      await expect(
        applyHostPlan(remote, plan, {
          approvedHash: hostPlanHash(plan),
          command: "opscrew canary abort",
          verifyLogin: async () => true,
        }),
      ).rejects.toThrow(
        /docker compose up -d --no-deps app-proxy' in \S*\/srv\/apps\/shop.*then run 'opscrew canary abort' again/s,
      );
    });
  },
);
