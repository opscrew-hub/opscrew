/**
 * The server's runner (`environment.runner: server`, plan.md "12."): the `github-runner` step of
 * the host plan (`platform-runner` for another Git platform), approved with it by its hash, after
 * the repository's check; the registration token fetched only while the step runs; and a
 * registration GitHub kept after a removal deleted through its API.
 */
import type { AnyRunner, ApplyOptions } from "@opscrew/connector-ssh-host";
import type { PhaseName } from "@opscrew/contracts";
import { listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import { runnerLabel, TOOLS } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { GithubSettingsChange } from "./github";
import { platformRunnerCalls, platformServerRunner, withListing } from "./platform";
import {
  checkRunnerRepository,
  deleteRegistrations,
  isPlatform,
  type RunnerPlace,
  type RunnerRepository,
  repositoryUrl,
} from "./repository";
import { runnerSuffix } from "./words";

/**
 * The server's runner's name on its Git platform, `<8 hex of the SHA-256 of host>-<app>-<env>`: two servers
 * of one environment never share it, and the platform never sees the server's address or name (`host`,
 * the login's host on this computer).
 */
export function serverRunnerName(plan: DeployPlan, host: string): string {
  return `${sha256Hex(host).slice(0, 8)}-${runnerSuffix(plan)}`;
}

/**
 * The server's runner as the `github-runner` step (`platform-runner` on another Git platform)
 * installs it, for `plan` on the server `host` of `arch`.
 */
export function serverRunner(
  plan: DeployPlan,
  server: { arch: "amd64" | "arm64"; host: string },
  repository: RunnerPlace,
): AnyRunner {
  if (isPlatform(repository)) {
    const name = serverRunnerName(plan, server.host);
    return platformServerRunner(plan, { arch: server.arch, name }, repository);
  }
  const { arch } = server;
  const asset = arch === "arm64" ? "linux-arm64" : "linux-x64";
  const label = runnerLabel(plan);
  const pin = TOOLS.githubRunner;
  return {
    label,
    name: serverRunnerName(plan, server.host),
    repositoryUrl: repositoryUrl(repository),
    version: pin.version,
    url: pin.assets[asset].url,
    sha256: pin.assets[asset].sha256,
    asset,
  };
}

/**
 * {@link serverRunner} for a provision: with the platform's client, one whose registration was
 * deleted there is registered again (GitHub's own installs say that themselves).
 */
export async function desiredRunner(
  plan: DeployPlan,
  server: { arch: "amd64" | "arm64"; host: string },
  repository: RunnerPlace | RunnerRepository,
): Promise<AnyRunner> {
  const step = serverRunner(plan, server, repository);
  return "client" in repository && step.platform !== undefined
    ? withListing(repository, plan, step)
    : step;
}

/**
 * The server's runner for `plan` (contracts/runners.md "Agents"): none unless its environment's
 * runner is `server`; otherwise the `github-runner` step for the server (its login's `host` and
 * its CPU), after checking the repository. A public repository whose outside contributors' runs
 * need no approval gives the `github-settings` change that allows the runner, and the refusal
 * without it.
 */
export async function planServerRunner(
  repository: RunnerRepository,
  plan: DeployPlan,
  server: { arch: "amd64" | "arm64"; host: string },
): Promise<{ step?: AnyRunner; settings?: GithubSettingsChange; refusal?: string }> {
  if (plan.environment?.runner !== "server") return {};
  const check = await checkRunnerRepository(repository, plan);
  return { step: await desiredRunner(plan, server, repository), ...check };
}

/**
 * What a host plan's runner steps call while they run: GitHub's tokens ({@link runnerTokens}), or
 * another platform's registration (`platformRunnerCalls`). `own` is the plan and the login's host
 * the runner's name is made from; none when a whole machine is taken back.
 */
export function runnerCalls(
  deps: Pick<PhaseDeps, "redactor" | "audit" | "reporter">,
  repository: () => Promise<RunnerRepository>,
  run: { phase: PhaseName; own?: { plan: DeployPlan; host: string } },
): Pick<ApplyOptions, "runnerToken" | "platformRunner"> {
  const { own, phase } = run;
  return {
    runnerToken: runnerTokens(deps, repository),
    platformRunner: platformRunnerCalls(
      deps,
      async () => {
        const repo = await repository();
        if (isPlatform(repo)) return repo;
        throw otherOrigin("another Git platform", "GitHub");
      },
      {
        phase,
        ...(own !== undefined
          ? { own: { app: own.plan.app.name, name: serverRunnerName(own.plan, own.host) } }
          : {}),
      },
    ),
  };
}

/** The stop for a runner of one platform while `origin` is on another. */
function otherOrigin(runner: string, origin: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The server has a runner of ${runner}, but this repository's origin is on ${origin} now, so OpsCrew cannot reach that runner's registration.`,
    {
      hint: "Point the remote origin back to the repository the runner serves, set environment.runner to github in the plan and run `opscrew provision`, which removes the runner. Then change origin again.",
    },
  );
}

/**
 * The host adapter's `runnerToken`: a registration or remove token from GitHub, fetched only when
 * the `github-runner` step runs and registered with the redactor; never written anywhere.
 */
export function runnerTokens(
  deps: Pick<PhaseDeps, "redactor">,
  repository: () => Promise<RunnerRepository>,
): NonNullable<ApplyOptions["runnerToken"]> {
  return async (kind) => {
    const known = await repository();
    if (isPlatform(known)) throw otherOrigin("GitHub", known.platform.displayName);
    const { api, owner, repo } = known;
    const token =
      kind === "registration"
        ? await api.runnerRegistrationToken(owner, repo)
        : await api.runnerRemoveToken(owner, repo);
    deps.redactor.addLiteral(token, `github-runner-${kind}-token`);
    return token;
  };
}

/**
 * After a host plan removed a runner whose registration GitHub kept (`ApplyResult.stillRegistered`),
 * deletes this environment's registration through GitHub's API; another app's is only named, for
 * the user to delete in the repository's settings.
 */
export async function removeKeptRegistrations(
  deps: Pick<PhaseDeps, "audit" | "reporter">,
  repository: () => Promise<RunnerRepository>,
  plan: DeployPlan,
  run: {
    phase: PhaseName;
    stillRegistered: readonly string[];
    /** The login's host on this computer, which the runner's name is made from. */
    host: string;
    /** The runner machine the runner was removed from, by name; the server's runner without. */
    machine?: string;
  },
): Promise<void> {
  // Another platform's registration goes before its runner does, so only GitHub keeps one.
  const others = run.stillRegistered.filter((app) => app !== plan.app.name);
  const { machine } = run;
  if (run.stillRegistered.includes(plan.app.name)) {
    const repo = await repository();
    const deleted = await deleteRegistrations(deps, repo, plan, {
      phase: run.phase,
      name: serverRunnerName(plan, run.host),
    });
    if (deleted > 0) {
      const which =
        machine === undefined
          ? `the server's runner of ${plan.app.name}`
          : `the runner of ${plan.app.name} on the runner machine ${machine}`;
      deps.reporter.info(
        `GitHub still listed ${which}, so OpsCrew removed its registration through GitHub's API.`,
      );
    }
  }
  if (others.length > 0) {
    deps.reporter.warn(
      `GitHub may still list the runners of ${listText(others)} that OpsCrew removed from ${machine === undefined ? "your server" : `the runner machine ${machine}`}. Remove them under the repository's Settings → Actions → Runners.`,
    );
  }
}
