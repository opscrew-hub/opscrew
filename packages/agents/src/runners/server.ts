/**
 * The server's runner (`environment.runner: server`, plan.md "12."): the `github-runner` step of
 * the host plan (`platform-runner` for another Git platform), approved with it by its hash, after
 * the repository's check; the registration token fetched only while the step runs; and a
 * registration GitHub kept after a removal deleted through its API.
 */
import type { AnyRunner, ApplyOptions, DesiredRunnerSops } from "@opscrew/connector-ssh-host";
import type { PhaseName } from "@opscrew/contracts";
import {
  ENCRYPTION_TOOLS,
  type EncryptionToolFacts,
  isSharedKeyTool,
  listText,
  OpsCrewError,
  sha256Hex,
} from "@opscrew/core";
import {
  APPS_DIR,
  ENCRYPTED_FILES_DIR,
  LOCAL_TOOLS,
  runnerLabel,
  TOOLS,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { HostPlanOutcome } from "../shared";
import { decryptedFilesOf } from "../shared/encrypted-files";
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
 * The pinned `sops` binary and local age key for the environment's runner (`runner-sops`, feature
 * 116, FR-11608, D7): uses `LOCAL_TOOLS.sops` so the runner gets the exact pinned version and
 * SHA-256 OpsCrew already fetches locally. `undefined` for a plan whose deploys decrypt no file.
 */
export function desiredRunnerSops(
  plan: DeployPlan,
  arch: "amd64" | "arm64",
): DesiredRunnerSops | undefined {
  if (decryptedFilesOf(plan).length === 0) return undefined;
  const pin = LOCAL_TOOLS.sops;
  const asset = pin.assets[arch === "arm64" ? "linux-arm64" : "linux-amd64"];
  return { version: pin.version, url: asset.url, sha256: asset.sha256, arch };
}

/** The row of the tool whose readers each have a key of their own that `opensWith` uses. */
function ownKeyTool(opensWith: EncryptionToolFacts["opensWith"]): EncryptionToolFacts {
  const found = Object.values(ENCRYPTION_TOOLS).find(
    (row) => row.key === "own" && row.opensWith === opensWith,
  );
  if (found === undefined) throw new Error(`no tool opens its files with ${opensWith}`);
  return found;
}

/**
 * Says the public half of each key a `runner-sops` step made on a runner and how the file gets
 * open to it (FR-11608, FR-12703), and for each one it removed how the file gets closed to it and
 * that the values need replacing (116 D5, FR-12706), and where the plain files of a removed
 * `environment.encryptedFiles` are. Never handles or prints any private key.
 */
export function reportRunnerSopsOutcome(
  deps: Pick<PhaseDeps, "reporter">,
  outcome: Partial<
    Pick<
      HostPlanOutcome,
      | "plan"
      | "runnerAgeRecipients"
      | "removedRunnerAgeRecipients"
      | "runnerGpgKeys"
      | "removedRunnerKeys"
    >
  >,
  plan?: Pick<DeployPlan, "app" | "environment">,
): void {
  const [file, ...others] = plan === undefined ? [] : decryptedFilesOf(plan);
  const named = file ?? "<file>";
  const rest =
    others.length === 0 ? "" : ` Do it for ${listText(others)} too, each the way its tool does.`;
  const ownKey = (app: string, kind: string) =>
    outcome.plan?.steps.some(
      ({ id, params }) => id === "runner-sops" && params.app === app && params.kind === kind,
    ) === true;
  const opened = `so that the runner can decrypt ${file ?? "the encrypted file"}.${rest} The private key stays on the runner and never leaves it.`;
  for (const [app, recipient] of Object.entries(outcome.runnerAgeRecipients ?? {})) {
    if (ownKey(app, "age")) {
      deps.reporter.info(
        `Runner age public key for ${app}: ${recipient}\n${ownKeyTool("reader").addKey(named)}, ${opened}`,
      );
      continue;
    }
    const updateCmd = file === undefined ? "sops updatekeys <file>" : `sops updatekeys ${file}`;
    deps.reporter.info(
      `Runner age public key for ${app}: ${recipient}\nAdd this public key to .sops.yaml and run \`${updateCmd}\` so the runner can decrypt ${file ?? "the encrypted file"}.${rest} The private key stays on the runner and never leaves it.`,
    );
  }
  for (const [app, recipient] of Object.entries(outcome.removedRunnerAgeRecipients ?? {})) {
    deps.reporter.warn(
      `Removed the runner's age key for ${app} (${recipient}). Remove that public key from .sops.yaml, run \`sops updatekeys\` and \`sops rotate\`, and change every value it could open.`,
    );
  }
  for (const [app, { fingerprint, email, publicKey }] of Object.entries(
    outcome.runnerGpgKeys ?? {},
  )) {
    deps.reporter.info(
      `Runner GnuPG public key for ${app} (${email}, fingerprint ${fingerprint}):\n${publicKey}\n${ownKeyTool("gpg").addKey(named, email)}, ${opened}`,
    );
  }
  for (const [app, keys] of Object.entries(outcome.removedRunnerKeys ?? {})) {
    for (const key of keys) {
      const after = "Then replace every value it could open.";
      if (key.kind === "given") {
        if (!isSharedKeyTool(key.tool)) continue;
        const { keyName, replaceKey } = ENCRYPTION_TOOLS[key.tool];
        deps.reporter.warn(
          `Removed the copy of the ${key.tool} ${keyName} ${key.id} from the runner of ${app}. Everyone who reads the file has the same key, so only encrypting the file again with a new one replaces it: ${replaceKey(named)}.${rest} ${after}`,
        );
        continue;
      }
      const email = key.kind === "gpg" ? key.email : undefined;
      const row = ownKeyTool(key.kind === "gpg" ? "gpg" : "reader");
      deps.reporter.warn(
        `Removed the runner's ${row.keyName} for ${app} (${email === undefined ? key.id : `${email}, fingerprint ${key.id}`}). ${row.replaceKey(named, email)}.${rest} ${after}`,
      );
    }
  }
  const app = plan?.app.name ?? "";
  const keyWent = [outcome.removedRunnerAgeRecipients, outcome.removedRunnerKeys].some(
    (removed) => removed?.[app] !== undefined,
  );
  // Also for a setting taken out of opscrew/plan.yaml by hand, where `env set` says nothing.
  if (
    keyWent &&
    plan?.environment?.encryptedFiles === undefined &&
    outcome.plan?.purpose !== "teardown" &&
    outcome.plan?.purpose !== "undo"
  ) {
    deps.reporter.warn(
      `If ${app} read files of the repository that its deploys decrypted (environment.encryptedFiles), the plain files of earlier deploys stay on its servers, in ${APPS_DIR}/${app}/${ENCRYPTED_FILES_DIR}. Once a deploy without them runs, delete that folder on each server.`,
    );
  }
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
): Promise<{
  step?: AnyRunner;
  settings?: GithubSettingsChange;
  refusal?: string;
}> {
  if (plan.environment?.runner !== "server") return {};
  const check = await checkRunnerRepository(repository, plan);
  return {
    step: await desiredRunner(plan, server, repository),
    ...check,
  };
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
