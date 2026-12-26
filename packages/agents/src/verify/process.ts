// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Go templates and shell variables are passed to Docker over SSH.
/**
 * `verify`'s process check for an app without a web process (feature 068, FR-6810, design 6.):
 * one read-only `docker inspect` of `app`'s container over the deploy user's shell. Also shared
 * with `waitAppReady` / `isAppReady` (`retarget/server-ops.ts`, FR-6812).
 */
import type { CheckResult, RemoteExec } from "@opscrew/contracts";
import {
  describeHold,
  errorMessage,
  HOLD_FILE,
  HOLD_STOPS,
  holdTest,
  LOCKED_HOLD_ID,
  OpsCrewError,
  parseHold,
  plural,
} from "@opscrew/core";
import { appDir, linuxGsmProcessCommand, linuxGsmService } from "@opscrew/iac-templates";
import { companionsOf, type DeployPlan, linuxGsmOf } from "@opscrew/plan-schema";
import { isDataEncrypted, readUnlockedState } from "../crypt/state";
import { namedEnvironmentFlag } from "../runners/words";
import { checkResult } from "../shared";
import { holdUnit } from "../shared/hold-unit";
import { UNKNOWN_ADDRESS_REMEDIATION } from "./checks";

/** `docker inspect`'s format for `app`'s container (plan.md design 6.). */
export const APP_INSPECT_FORMAT =
  "{{.State.Status}} {{.State.Restarting}} {{.RestartCount}} {{if .State.Health}}{{.State.Health.Status}}{{end}}{{if .State.Error}} start-error{{end}}";

/** {@link APP_INSPECT_FORMAT} and what each kept run of `linuxgsm`'s check printed (#650). */
const LINUXGSM_INSPECT_FORMAT = `${APP_INSPECT_FORMAT}{{if .State.Health}}{{range .State.Health.Log}} word={{.Output}}{{end}}{{end}}`;

/** A Compose project name as Compose allows it (checked before it reaches a shell command). */
const PROJECT_NAME = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * What `verify` says first of an app without a web process when no check failed: that it runs, unless
 * its own check only warns, as when someone stopped it (#650).
 */
export function appRunsLine(app: string, checks: readonly CheckResult[], summary: string): string {
  return checks.some(({ id, status }) => id === "app-running" && status === "warn")
    ? `No check of ${app} failed, but read the warning about its process (${summary}).`
    : `${app} is running (${summary}).`;
}

/** Parsed state from {@link APP_INSPECT_FORMAT}. */
export interface AppProcessState {
  /** Docker container status (`running`, `exited`, `restarting`, `created`, `paused`, `dead`). */
  status: string;
  /** True when Docker is restarting the container (`State.Restarting`). */
  restarting: boolean;
  /** Number of restarts since the container was created (each deploy recreates it). */
  restartCount: number;
  /** Docker health status (`healthy`, `unhealthy`, `starting`), absent when disabled or unset. */
  health?: string;
  /** True when Docker could not start the container's program (`State.Error`). */
  startError?: true;
  /** What `linuxgsm`'s check printed last: `running`, `working`, `stopped` or `down` (#650). */
  word?: string;
}

/** Result of reading `app`'s container state over SSH. */
export type AppProcessRead =
  | { ok: true; state: AppProcessState }
  | { ok: false; missing: boolean; reason: string };

/**
 * The fixed read-only command that finds `service`'s container in Compose project `app` (running
 * or exited, never one-off) and inspects it with {@link APP_INSPECT_FORMAT}.
 */
export function serviceInspectCommand(
  app: string,
  service: string,
  format: string = APP_INSPECT_FORMAT,
): string {
  if (!PROJECT_NAME.test(app)) {
    throw new OpsCrewError("INTERNAL", `Not a Compose project name: ${app}`);
  }
  if (!PROJECT_NAME.test(service)) {
    throw new OpsCrewError("INTERNAL", `Not a Compose service name: ${service}`);
  }
  const missingLabel = service === "app" ? "no app container" : `no ${service} container`;
  const find = `docker ps -aq --filter label=com.docker.compose.project=${app} --filter label=com.docker.compose.service=${service} --filter label=com.docker.compose.oneoff=False`;
  return `ids="$(${find})" && id="$(printf '%s\n' "$ids" | head -n 1)" && { [ -n "$id" ] || { echo '${missingLabel}' >&2; exit 1; }; } && docker inspect --format '${format}' "$id"`;
}

/**
 * The fixed read-only command that finds `app`'s container in Compose project `app` (running or
 * exited, never one-off) and inspects it with {@link APP_INSPECT_FORMAT}.
 */
export function appInspectCommand(app: string): string {
  return serviceInspectCommand(app, "app");
}

/** Parses one line of {@link APP_INSPECT_FORMAT}; undefined when unreadable. */
export function parseAppInspect(stdout: string): AppProcessState | undefined {
  const parts = stdout.trim().split(/\s+/);
  const [status, restartingRaw, restartsRaw, ...rest] = parts;
  if (!status || (restartingRaw !== "true" && restartingRaw !== "false")) return undefined;
  if (restartsRaw === undefined || !/^\d+$/.test(restartsRaw)) return undefined;
  const healthRaw = ["healthy", "unhealthy", "starting"].find((health) => health === rest[0]);
  const word = rest.findLast((part) => part.startsWith("word="))?.slice("word=".length);
  return {
    status,
    restarting: restartingRaw === "true",
    restartCount: Number(restartsRaw),
    ...(healthRaw !== undefined ? { health: healthRaw } : {}),
    ...(rest.includes("start-error") ? { startError: true as const } : {}),
    ...(word !== undefined ? { word } : {}),
  };
}

/** Reads `service`'s container state over `remote` with one `docker inspect`. */
export async function readServiceProcessState(
  remote: RemoteExec,
  app: string,
  service: string,
  timeoutMs = 30_000,
  format: string = APP_INSPECT_FORMAT,
): Promise<AppProcessRead> {
  const command = serviceInspectCommand(app, service, format);
  let result: Awaited<ReturnType<RemoteExec["run"]>>;
  try {
    result = await remote.run(command, { timeoutMs });
  } catch (error) {
    return { ok: false, missing: false, reason: errorMessage(error) };
  }
  if (result.timedOut) {
    return { ok: false, missing: false, reason: "the command timed out" };
  }
  if (result.exitCode !== 0) {
    const missingLabel = service === "app" ? "no app container" : `no ${service} container`;
    const missing = result.stderr.includes(missingLabel);
    return {
      ok: false,
      missing,
      reason: missing ? missingLabel : `exit code ${result.exitCode}`,
    };
  }
  const state = parseAppInspect(result.stdout);
  if (state === undefined) {
    return { ok: false, missing: false, reason: "Docker returned an unreadable container state" };
  }
  return { ok: true, state };
}

/** Reads `app`'s container state over `remote` with one `docker inspect`. */
export async function readAppProcessState(
  remote: RemoteExec,
  app: string,
  timeoutMs = 30_000,
  format: string = APP_INSPECT_FORMAT,
): Promise<AppProcessRead> {
  return readServiceProcessState(remote, app, "app", timeoutMs, format);
}

/**
 * Why `opscrew start` can't start the stopped app, and what ends that: a hold that stops it, or
 * encrypted data that is locked or on its way into or out of its volume. Undefined when it can.
 */
async function startWaits(
  shell: RemoteExec,
  plan: DeployPlan,
  flag: string,
): Promise<{ why: string; next: string } | undefined> {
  const dir = appDir(plan);
  const again = `then run \`opscrew verify${flag}\` again.`;
  const unread = {
    why: "OpsCrew could not read why",
    next: `Check that the server is on and reachable over SSH (\`opscrew status${flag}\`), ${again}`,
  };
  try {
    if (isDataEncrypted(plan)) {
      const state = await readUnlockedState(shell, plan.app.name);
      if (state === "locked") {
        return {
          why: "its encrypted data is locked",
          next: `Unlock it with \`opscrew unlock${flag}\`, ${again}`,
        };
      }
      if (state === "moving") {
        return {
          why: "the move of its data into or out of the encrypted volume is unfinished",
          next: `Finish it with \`opscrew provision${flag}\`, ${again}`,
        };
      }
    }
    const read = await shell.run(
      `if ${holdTest(dir)}; then echo "held $(cat "${dir}/${HOLD_FILE}")"; fi`,
      { timeoutMs: 30_000 },
    );
    if (read.exitCode !== 0 || read.timedOut) return unread;
    const text = /^held ?([\s\S]*)$/m.exec(read.stdout)?.[1];
    if (text === undefined) return undefined;
    const hold = parseHold(text);
    const locked = hold.by === "encryption" && hold.id === LOCKED_HOLD_ID;
    if (!locked && !(HOLD_STOPS[hold.by] as readonly string[]).includes("app-control")) {
      return undefined;
    }
    const { who, end } = describeHold(hold, flag, holdUnit(plan));
    return { why: `${who.charAt(0).toLowerCase()}${who.slice(1)} holds the app`, next: end };
  } catch {
    return unread;
  }
}

/**
 * Checks that `app`'s container runs (and, with `app.healthCheck.kind === "command"`, is healthy)
 * over the deploy user's shell (`shell`). Fails when not running, restarting or unhealthy; warns
 * when `restartCount > 0` (FR-6810), when someone stopped the container, and while LinuxGSM works on
 * the game or has stopped it (#650).
 */
export async function appProcessCheck(
  shell: RemoteExec | undefined,
  plan: DeployPlan,
  options: { flag?: string } = {},
): Promise<CheckResult> {
  const id = "app-running";
  const title = "The app's process runs";
  const flag = options.flag ?? namedEnvironmentFlag(plan);
  const logs = `opscrew logs${flag}`;
  const statusCmd = `opscrew status${flag}`;
  const verifyCmd = `opscrew verify${flag}`;

  if (linuxGsmOf(plan) !== undefined) {
    const unit = linuxGsmService(plan);
    const result = await shell
      ?.run(linuxGsmProcessCommand(plan), { timeoutMs: 30_000 })
      .catch(() => undefined);
    if (result === undefined || result.exitCode === 255 || result.timedOut) {
      return checkResult(
        id,
        title,
        "high",
        "fail",
        `The SSH check for LinuxGSM service ${unit} ${result?.timedOut ? "timed out" : "could not complete"}.`,
        {
          remediation:
            shell === undefined
              ? UNKNOWN_ADDRESS_REMEDIATION
              : `Check SSH access to the server, then run \`${verifyCmd}\` again.`,
        },
      );
    }
    if (result.exitCode === 0) {
      return checkResult(
        id,
        title,
        "high",
        "pass",
        `LinuxGSM service ${unit} is active and has live tasks.`,
      );
    }
    return checkResult(
      id,
      title,
      "high",
      "fail",
      // systemctl is-active returns 3 for an inactive unit. Other failures include an
      // active unit with no live tasks, so do not claim the game stopped in those cases.
      result.exitCode === 3
        ? `LinuxGSM service ${unit} is not active.`
        : `Could not confirm live tasks for LinuxGSM service ${unit}.`,
      {
        remediation: `Check \`systemctl status ${unit}\` on the server, then run \`${verifyCmd}\` again.`,
      },
    );
  }

  if (shell === undefined) {
    return checkResult(
      id,
      title,
      "high",
      "fail",
      "OpsCrew has no SSH login to the server on this computer, so it cannot check the app's container.",
      { remediation: UNKNOWN_ADDRESS_REMEDIATION },
    );
  }

  const check = plan.app.healthCheck;
  const isCommand = check?.kind === "command";
  const isLinuxGsm = check?.kind === "linuxgsm";
  const read = await readAppProcessState(
    shell,
    plan.app.name,
    undefined,
    isLinuxGsm ? LINUXGSM_INSPECT_FORMAT : APP_INSPECT_FORMAT,
  );
  if (!read.ok) {
    if (read.missing) {
      return checkResult(id, title, "high", "fail", "No app container was found on the server.", {
        remediation: `Check that the latest deploy run succeeded and look at the server with \`${statusCmd}\`.`,
      });
    }
    return checkResult(
      id,
      title,
      "high",
      "fail",
      `Could not check the app's container on the server (${read.reason}).`,
      {
        remediation: `Check that the server is on and reachable over SSH (\`${statusCmd}\`), then run \`${verifyCmd}\` again.`,
      },
    );
  }

  const { status, restarting, restartCount, health, startError, word } = read.state;

  if (restarting || status === "restarting") {
    const suffix =
      restartCount > 0 ? ` (${plural(restartCount, "restart")} since the last deploy)` : "";
    return checkResult(id, title, "high", "fail", `The app's container is restarting${suffix}.`, {
      remediation: `Read its logs (\`${logs}\`) to see why it exits, fix the app, and push a new deploy.`,
    });
  }

  // Docker starts a container that ends by itself again, so this one was stopped by someone.
  if (status === "exited" && startError === undefined) {
    const waits = await startWaits(shell, plan, flag);
    if (waits !== undefined) {
      return checkResult(
        id,
        title,
        "high",
        "fail",
        `The app's container is stopped: ${waits.why}.`,
        { remediation: waits.next },
      );
    }
    return checkResult(
      id,
      title,
      "high",
      "warn",
      "The app's container is stopped. Docker starts one that ends by itself again, so someone stopped it.",
      { remediation: `Start it with \`opscrew start${flag}\`, then run \`${verifyCmd}\` again.` },
    );
  }

  if (status !== "running") {
    const suffix =
      restartCount > 0 ? ` (${plural(restartCount, "restart")} since the last deploy)` : "";
    return checkResult(
      id,
      title,
      "high",
      "fail",
      `The app's container is ${status} instead of running${suffix}.`,
      {
        remediation: `Read its logs (\`${logs}\`) to see why it stopped, fix the app, and push a new deploy.`,
      },
    );
  }

  if (isCommand && health !== "healthy") {
    const suffix =
      restartCount > 0 ? ` (${plural(restartCount, "restart")} since the last deploy)` : "";
    if (health === "starting") {
      return checkResult(
        id,
        title,
        "high",
        "fail",
        `The app's container is running, and its health check (\`${check.command}\`) is still starting${suffix}.`,
        {
          remediation: `Wait a minute and run \`${verifyCmd}\` again; if it stays starting, read its logs (\`${logs}\`).`,
        },
      );
    }
    if (health === undefined) {
      return checkResult(
        id,
        title,
        "high",
        "fail",
        `The app's container is running, but Docker reports no health status for \`${check.command}\`${suffix}.`,
        {
          remediation: `Push a deploy so the container runs with the planned health check, then run \`${verifyCmd}\` again.`,
        },
      );
    }
    return checkResult(
      id,
      title,
      "high",
      "fail",
      `The app's container is running, but its health check (\`${check.command}\`) reports ${health} instead of healthy${suffix}.`,
      {
        remediation: `Read its logs (\`${logs}\`) and run \`${check.command}\` inside the container to see why the health check fails.`,
      },
    );
  }

  if (isLinuxGsm && health !== "healthy") {
    const result = (status: "warn" | "fail", message: string, remediation: string) =>
      checkResult(id, title, "high", status, message, { remediation });
    if (word === "working") {
      return result(
        "warn",
        "The app's container is running, but the game isn't yet: LinuxGSM is installing, updating or starting it.",
        `Wait until it is done (\`${logs}\` shows how far it is), then run \`${verifyCmd}\` again.`,
      );
    }
    if (word === "stopped") {
      return result(
        "warn",
        "The app's container is running, but the game isn't: it was stopped with LinuxGSM's `stop`.",
        `Start it with \`opscrew restart${flag}\`, then run \`${verifyCmd}\` again.`,
      );
    }
    if (health === undefined) {
      return result(
        "fail",
        "The app's container is running, but Docker reports no health status for LinuxGSM's game.",
        `Push a deploy so the container runs with the planned health check, then run \`${verifyCmd}\` again.`,
      );
    }
    return result(
      "fail",
      "The app's container is running, but LinuxGSM's game does not run in it.",
      `Read its logs (\`${logs}\`) to see why the game did not start, fix the cause, and push a new deploy.`,
    );
  }

  if (restartCount > 0) {
    return checkResult(
      id,
      title,
      "high",
      "warn",
      isCommand || isLinuxGsm
        ? `The app's container is running and healthy, but it restarted ${plural(restartCount, "time")} since the last deploy.`
        : `The app's container is running, but it restarted ${plural(restartCount, "time")} since the last deploy.`,
      {
        remediation: `Read its logs (\`${logs}\`) to see why it restarted (it may have crashed or run out of memory).`,
      },
    );
  }

  return checkResult(
    id,
    title,
    "high",
    "pass",
    isCommand
      ? `The app's container is running and healthy (\`${check.command}\`), with no restarts since the last deploy.`
      : isLinuxGsm
        ? "LinuxGSM's game runs in the app's container, with no restarts since the last deploy."
        : "The app's container is running, with no restarts since the last deploy.",
  );
}

/**
 * Checks that every enabled companion container (`plan.companions`, Feature 070) is running (and
 * healthy when it declares `healthCheck`) over the deploy user's shell. Returns `[]` when the plan
 * has no enabled companions.
 */
export async function companionProcessChecks(
  shell: RemoteExec | undefined,
  plan: DeployPlan,
  options: { flag?: string } = {},
): Promise<CheckResult[]> {
  const companions = companionsOf(plan);
  if (companions.length === 0) return [];
  const flag = options.flag ?? namedEnvironmentFlag(plan);
  const statusCmd = `opscrew status${flag}`;
  const verifyCmd = `opscrew verify${flag}`;

  if (shell === undefined) {
    return [
      checkResult(
        "companions-running",
        "Companion containers are running",
        "high",
        "skip",
        `Skipped companion container checks (${companions.map((c) => c.name).join(", ")}): OpsCrew has no SSH login to the server on this computer.`,
        {
          remediation: `Run \`${statusCmd}\` or \`${verifyCmd}\` from the machine with the server's deploy key to verify companion container health.`,
        },
      ),
    ];
  }

  const results: CheckResult[] = [];
  for (const companion of companions) {
    const id = `companion-${companion.name}-running`;
    const title = `Companion ${companion.name} is running`;
    const logsCmd = `opscrew logs${flag} --part ${companion.name}`;
    const read = await readServiceProcessState(shell, plan.app.name, companion.name);
    if (!read.ok) {
      results.push(
        read.missing
          ? checkResult(
              id,
              title,
              "high",
              "fail",
              `No container was found for companion ${companion.name} on the server.`,
              {
                remediation: `Check that the latest deploy run succeeded and inspect the server with \`${statusCmd}\`.`,
              },
            )
          : checkResult(
              id,
              title,
              "high",
              "fail",
              `Could not check companion ${companion.name} on the server (${read.reason}).`,
              {
                remediation: `Check that the server is reachable over SSH (\`${statusCmd}\`), then run \`${verifyCmd}\` again.`,
              },
            ),
      );
      continue;
    }

    const { status, restarting, restartCount, health } = read.state;
    const hasHc = companion.healthCheck !== undefined;
    const suffix =
      restartCount > 0 ? ` (${plural(restartCount, "restart")} since the last deploy)` : "";

    if (restarting || status === "restarting") {
      results.push(
        checkResult(
          id,
          title,
          "high",
          "fail",
          `Companion ${companion.name} is restarting${suffix}.`,
          {
            remediation: `Read its logs (\`${logsCmd}\`) to see why it exits, fix its configuration, and deploy again.`,
          },
        ),
      );
      continue;
    }

    if (status !== "running") {
      results.push(
        checkResult(
          id,
          title,
          "high",
          "fail",
          `Companion ${companion.name} is ${status} instead of running${suffix}.`,
          {
            remediation: `Read its logs (\`${logsCmd}\`) to see why it stopped, then deploy again.`,
          },
        ),
      );
      continue;
    }

    if (hasHc && health !== "healthy") {
      const detail =
        health === "starting"
          ? `Companion ${companion.name} is running, and its health check is still starting${suffix}.`
          : health === undefined
            ? `Companion ${companion.name} is running, but Docker reports no health status for its planned healthCheck${suffix}.`
            : `Companion ${companion.name} is running, but its health check reports ${health} instead of healthy${suffix}.`;
      results.push(
        checkResult(id, title, "high", "fail", detail, {
          remediation: `Read its logs (\`${logsCmd}\`) and run \`${verifyCmd}\` again once healthy.`,
        }),
      );
      continue;
    }

    if (restartCount > 0) {
      results.push(
        checkResult(
          id,
          title,
          "high",
          "warn",
          hasHc
            ? `Companion ${companion.name} is running and healthy, but it restarted ${plural(restartCount, "time")} since the last deploy.`
            : `Companion ${companion.name} is running, but it restarted ${plural(restartCount, "time")} since the last deploy.`,
          {
            remediation: `Read its logs (\`${logsCmd}\`) to see why it restarted (it may have crashed or run out of memory).`,
          },
        ),
      );
      continue;
    }

    results.push(
      checkResult(
        id,
        title,
        "high",
        "pass",
        hasHc
          ? `Companion ${companion.name} is running and healthy, with no restarts since the last deploy.`
          : `Companion ${companion.name} is running, with no restarts since the last deploy.`,
      ),
    );
  }
  return results;
}
