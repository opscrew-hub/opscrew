/**
 * A self-hosted runner's state for `status` and `secure` (FR-1530): registered and online or
 * offline, its version against GitHub's releases (GitHub stops sending jobs to a runner 30 days
 * after a release it did not take), and the repository's visibility with its fork-PR policy. On
 * another Git platform: registered, online or offline, and the visibility; drift compares its
 * version with the pinned one.
 */
import type { ForkPrApprovalPolicy } from "@opscrew/connector-github";
import type { CheckResult, RemoteExec } from "@opscrew/contracts";
import {
  ENCRYPTION_TOOLS,
  type EncryptionTool,
  errorText,
  isUserFacingError,
  listText,
  orText,
  plural,
  upperFirst,
} from "@opscrew/core";
import { runnerLabel } from "@opscrew/iac-templates";
import { type DeployPlan, onGitHub } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { checkResult } from "../shared";
import {
  decryptedFilesOf,
  decryptedFilesSetting,
  decryptedFileTools,
  readAppFiles,
  runnerKeyTool,
} from "../shared/encrypted-files";
import { readEncryptedEnvFile } from "../shared/values-file";
import { type RunnerRepository as GitHubRepository, SAFE_FORK_PR_POLICY } from "./github";
import { type RunnerHostServices, readFromRunnerMachine } from "./machine";
import { type PlatformRepository, platformRegistration } from "./platform";
import {
  type KeyedFile,
  publicKeyLines,
  type RunnerPublicKey,
  readRunnerPublicKey,
} from "./public-key";
import {
  isPlatform,
  plannedWording,
  type RunnerRepository,
  type RunnerRepositoryServices,
  runnerRepository,
} from "./repository";
import { planWhere } from "./words";

/** GitHub's runner releases, newest first (the first page is months of them). */
const RELEASES_URL = "https://api.github.com/repos/actions/runner/releases?per_page=30";

/** A runner this many days behind a release it did not take is warned about (GitHub stops at 30). */
const BEHIND_DAYS = 21;

const ReleasesSchema = z.array(
  z.object({
    tag_name: z.string(),
    published_at: z.string().nullable(),
    draft: z.boolean(),
    prerelease: z.boolean(),
  }),
);

/** What `runnerStatus` found. */
export interface RunnerStatus {
  /** The repository's Git platform lists a runner with the environment's label. */
  registered: boolean;
  online?: boolean;
  version?: string;
  /** More than 21 days behind a newer GitHub release; undefined when the releases were unreadable. */
  behind?: boolean;
  /** GitHub's newest runner release, when it was read. */
  latest?: string;
  visibility: "public" | "private" | "internal";
  /** A public repository's approval policy for fork pull requests. */
  forkPrApproval?: ForkPrApprovalPolicy;
}

/** `2.338.0` as numbers; undefined for anything else. */
function versionOf(text: string): number[] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text.trim());
  return match === null ? undefined : match.slice(1).map(Number);
}

/** True when version `a` is older than `b`. */
function older(a: number[], b: number[]): boolean {
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}

/**
 * GitHub's published runner releases newer than `version`, oldest first, and the newest release;
 * undefined when GitHub's release list could not be read.
 */
async function releasesAfter(
  deps: Pick<PhaseDeps, "fetch">,
  version: string | undefined,
): Promise<{ newer: { version: string; publishedAt: Date }[]; latest?: string } | undefined> {
  let json: unknown;
  try {
    const response = await deps.fetch(RELEASES_URL, {
      headers: { accept: "application/vnd.github+json" },
    });
    if (!response.ok) return undefined;
    json = await response.json();
  } catch {
    return undefined;
  }
  const parsed = ReleasesSchema.safeParse(json);
  if (!parsed.success) return undefined;
  const releases = parsed.data.flatMap((release) => {
    const parts = versionOf(release.tag_name);
    return release.draft || release.prerelease || parts === undefined || !release.published_at
      ? []
      : [{ version: parts.join("."), parts, publishedAt: new Date(release.published_at) }];
  });
  const current = version === undefined ? undefined : versionOf(version);
  const newer = releases
    .filter((release) => current !== undefined && older(current, release.parts))
    .sort((a, b) => a.publishedAt.getTime() - b.publishedAt.getTime());
  const latest = releases.reduce<(typeof releases)[number] | undefined>(
    (top, release) => (top === undefined || older(top.parts, release.parts) ? release : top),
    undefined,
  );
  return {
    newer: newer.map(({ version: v, publishedAt }) => ({ version: v, publishedAt })),
    ...(latest !== undefined ? { latest: latest.version } : {}),
  };
}

/** {@link runnerStatus} on a Git platform other than GitHub. */
async function platformStatus(
  repository: PlatformRepository,
  plan: DeployPlan,
): Promise<RunnerStatus> {
  const repo = await repository.client.getRepo(repository.remote);
  const runner = await platformRegistration(repository, plan);
  return {
    registered: runner !== undefined,
    ...(runner !== undefined ? { online: runner.online } : {}),
    visibility: repo.visibility ?? (repo.private ? "private" : "public"),
  };
}

/**
 * The environment's self-hosted runner as its Git platform lists it.
 */
export async function runnerStatus(
  deps: Pick<PhaseDeps, "fetch" | "clock">,
  repository: RunnerRepository,
  plan: DeployPlan,
): Promise<RunnerStatus> {
  return isPlatform(repository)
    ? platformStatus(repository, plan)
    : githubStatus(deps, repository, plan);
}

/**
 * The environment's self-hosted runner as GitHub lists it (its label `opscrew-<app>-<env>`), its
 * version against GitHub's runner releases, and the repository's visibility with, for a public
 * one, its fork-PR approval policy (contracts/runners.md "Agents"). Read-only.
 */
async function githubStatus(
  deps: Pick<PhaseDeps, "fetch" | "clock">,
  repository: GitHubRepository,
  plan: DeployPlan,
): Promise<RunnerStatus> {
  const { api, owner, repo } = repository;
  const visibility = await api.repositoryVisibility(owner, repo);
  const forkPrApproval =
    visibility === "public" ? await api.forkPrApprovalPolicy(owner, repo) : undefined;
  const label = runnerLabel(plan);
  const runners = (await api.listRunners(owner, repo)).filter((r) => r.labels.includes(label));
  const runner = runners.find((r) => r.status === "online") ?? runners[0];
  const releases = runner === undefined ? undefined : await releasesAfter(deps, runner.version);
  const now = deps.clock.now().getTime();
  const behind =
    releases === undefined || runner?.version === undefined
      ? undefined
      : releases.newer.some((r) => now - r.publishedAt.getTime() > BEHIND_DAYS * 86_400_000);
  return {
    registered: runner !== undefined,
    ...(runner !== undefined ? { online: runner.status === "online" } : {}),
    ...(runner?.version !== undefined ? { version: runner.version } : {}),
    ...(behind !== undefined ? { behind } : {}),
    ...(releases?.latest !== undefined ? { latest: releases.latest } : {}),
    visibility,
    ...(forkPrApproval !== undefined ? { forkPrApproval } : {}),
  };
}

/** `the runner machine <name>` for `runner: host`; undefined on another runner. */
function machineOf(plan: DeployPlan): string | undefined {
  const name = plan.environment?.runnerHost?.name;
  return plan.environment?.runner === "host" && name !== undefined
    ? `the runner machine ${name}`
    : undefined;
}

/** `the server's runner`, `the local runner` or `the runner on the runner machine <name>`. */
function runnerWords(plan: DeployPlan): string {
  const machine = machineOf(plan);
  if (machine !== undefined) return `the runner on ${machine}`;
  return plan.environment?.runner === "local" ? "the local runner" : "the server's runner";
}

/** The machine the runner runs on: the runner machine, else `<the runner>'s machine`. */
function runnerMachine(plan: DeployPlan): string {
  return machineOf(plan) ?? `${runnerWords(plan)}'s machine`;
}

/** What to check while the runner is offline: the server, or the runner machine. */
function offlineCheck(plan: DeployPlan): string {
  return machineOf(plan) ?? "the server";
}

/** The command that brings the runner back. */
async function fixOf(root: string, plan: DeployPlan): Promise<string> {
  const env = plan.environment?.name ?? "prod";
  return plan.environment?.runner === "local"
    ? `\`opscrew runner start --env ${env}\``
    : `\`opscrew provision${(await planWhere(root, plan)).flag}\``;
}

/**
 * The environment's runner as its Git platform has it, for `status` and `secure`: none on the
 * platform's machines; `unreadable` says why it could not be read.
 */
async function readRunner(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: RunnerRepositoryServices,
): Promise<RunnerStatus | { unreadable: string } | undefined> {
  if ((plan.environment?.runner ?? "github") === "github") return undefined;
  try {
    return await runnerStatus(deps, await runnerRepository(deps, services), plan);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return { unreadable: errorText(error) };
  }
}

/**
 * The runner's checks for `secure` (FR-1530), none on GitHub's machines: offline is a warning, as
 * is a version more than 21 days behind a newer GitHub release; a public repository whose outside
 * contributors' workflow runs need no approval fails as high. A local runner that is not running
 * passes (it runs only while started). Skipped when GitHub could not be read.
 */
export async function runnerChecks(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: RunnerRepositoryServices = {},
): Promise<CheckResult[]> {
  const status = await readRunner(deps, plan, services);
  if (status === undefined) return [];
  const label = runnerLabel(plan);
  const which = runnerWords(plan);
  const platform = plannedWording(plan).name;
  if ("unreadable" in status) {
    return [
      checkResult(
        "runner",
        `The self-hosted runner ${label} is online and current`,
        "medium",
        "skip",
        `OpsCrew could not read ${which} at ${platform}. ${status.unreadable}`,
      ),
    ];
  }
  const results: CheckResult[] = [];
  const local = plan.environment?.runner === "local";
  const fix = await fixOf(deps.paths.root, plan);
  const online = `The self-hosted runner ${label} is online`;
  if (!status.registered) {
    results.push(
      local
        ? checkResult(
            "runner-online",
            online,
            "low",
            "pass",
            `The local runner is not running; it runs only while ${fix} does.`,
          )
        : checkResult(
            "runner-online",
            online,
            "medium",
            "warn",
            `${platform} lists no runner for this environment, so its deploy jobs wait.`,
            { remediation: `Run ${fix}, which installs it again.` },
          ),
    );
  } else if (status.online === false) {
    results.push(
      checkResult(
        "runner-online",
        online,
        "medium",
        "warn",
        `${platform} lists ${which} as offline, so the environment's deploy jobs wait.`,
        {
          remediation: local
            ? `Start it with ${fix}.`
            : `Check that ${offlineCheck(plan)} is up, then run ${fix}, which starts it again.`,
        },
      ),
    );
  } else {
    results.push(
      checkResult("runner-online", online, "medium", "pass", `${upperFirst(which)} is online.`),
    );
  }
  if (status.behind === true) {
    results.push(
      checkResult(
        "runner-version",
        `The self-hosted runner ${label} takes GitHub's runner releases`,
        "medium",
        "warn",
        `${upperFirst(which)} runs ${status.version}, over ${plural(BEHIND_DAYS, "day")} behind a newer release (GitHub's newest is ${status.latest}); GitHub stops sending it jobs 30 days after a release.`,
        {
          remediation: `Run ${fix}: it installs the pinned runner, which then updates itself.`,
        },
      ),
    );
  }
  const files = decryptedFilesOf(plan);
  if (files.length > 0 || !onGitHub(plan.cicd)) {
    const safe = status.visibility === "private";
    const { key, replace } = await keyWords(deps, plan);
    results.push(
      checkResult(
        "runner-public-repository",
        "The self-hosted runner serves a private repository",
        "high",
        safe ? "pass" : "fail",
        safe
          ? "The repository is private."
          : files.length > 0
            ? `The repository is ${status.visibility} on ${platform}, and this environment decrypts ${listText(files)} on ${runnerMachine(plan)}: anyone who can run a job on that runner could read ${key}.`
            : `The repository is ${status.visibility} on ${platform}: ${status.visibility === "internal" ? "anyone with an account there" : "anyone"} could propose a change whose jobs run on ${runnerMachine(plan)}.`,
        safe
          ? {}
          : {
              remediation:
                files.length > 0
                  ? `Make the repository private, or clear ${decryptedFilesSetting(plan)}. Then replace the key, which somebody may have read, and every secret in ${listText(files)}.${replace}`
                  : "Make the repository private, or set environment.runner to github.",
            },
      ),
    );
  } else if (status.visibility === "public") {
    const safe = status.forkPrApproval === SAFE_FORK_PR_POLICY;
    results.push(
      checkResult(
        "runner-public-repository",
        "Outside contributors' workflow runs need approval before the self-hosted runner runs them",
        "high",
        safe ? "pass" : "fail",
        safe
          ? "The repository is public, and every outside contributor's workflow runs need your approval first."
          : `The repository is public, and outside contributors' workflow runs need no approval from you (its policy is ${status.forkPrApproval}): a pull request from a fork could run its own code on ${runnerMachine(plan)}.`,
        safe
          ? {}
          : {
              remediation: `Run ${fix}, which asks to require approval for every outside contributor, make the repository private, or set environment.runner to github.`,
            },
      ),
    );
  }
  return results;
}

/** Extra collaborators for {@link runnerStatusLines}, which reads the public half of the runner's key. */
export interface RunnerStatusServices extends RunnerRepositoryServices {
  /** Already-open read-only SSH shell to the app server (`runner: server`). */
  runnerShell?: RemoteExec;
  /** Runner machine SSH collaborators (`runner: host`). */
  runnerMachine?: RunnerHostServices;
}

/** The key a deploy opens the plan's encrypted files with, in a sentence, and how it is replaced. */
async function keyWords(deps: PhaseDeps, plan: DeployPlan) {
  const tools = await decryptedFileTools(deps, plan);
  const [file] = decryptedFilesOf(plan);
  const [tool, ...others] = tools;
  const names = tools.map((one) => {
    const { key, keyName } = ENCRYPTION_TOOLS[one];
    return key === "own" ? `its ${keyName}` : `its copy of the ${one} ${keyName}`;
  });
  return {
    key: names.length === 0 ? "the key that opens them" : orText([...new Set(names)]),
    replace:
      tool === undefined || others.length > 0 || file === undefined
        ? ""
        : ` With ${tool}: ${ENCRYPTION_TOOLS[tool].replaceKey(file)}.`,
  };
}

/** The public half of the key the runner made for the plan's encrypted files. Never throws. */
async function runnerPublicKey(
  deps: PhaseDeps,
  plan: DeployPlan,
  tool: EncryptionTool,
  services: RunnerStatusServices,
): Promise<RunnerPublicKey | undefined> {
  const read = (shell: RemoteExec) => readRunnerPublicKey(shell, plan.app.name, tool);
  if (plan.environment?.runner === "host") {
    return readFromRunnerMachine(deps, plan, read, services.runnerMachine);
  }
  return plan.environment?.runner === "server" && services.runnerShell !== undefined
    ? read(services.runnerShell)
    : undefined;
}

/** What `status` says of the files the runner decrypts and of its key (FR-11611, FR-12703). */
async function encryptedFileLines(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: RunnerStatusServices,
): Promise<string[]> {
  const files = decryptedFilesOf(plan);
  if (files.length === 0) return [];
  const lines: string[] = [];
  const keyed: KeyedFile[] = [];
  const valuesFile = plan.environment?.encryptedEnvFile;
  if (valuesFile !== undefined) {
    const tool = (await readEncryptedEnvFile(deps, plan))?.tool;
    if (tool === undefined) {
      lines.push(`  encrypted values: ${valuesFile} (decrypted on the runner)`);
    } else {
      keyed.push({ file: valuesFile, tool });
      lines.push(
        `  encrypted values: ${valuesFile} (${tool}, decrypted on the runner; change them ${ENCRYPTION_TOOLS[tool].change(valuesFile)})`,
      );
    }
  }
  for (const { file, mountPath, found } of readAppFiles(deps, plan)) {
    if (found !== undefined) keyed.push({ file, tool: found.tool });
    lines.push(
      `  encrypted file: ${file}, which the app reads at ${mountPath} (${found === undefined ? "" : `${found.tool}, `}decrypted on the runner)`,
    );
  }
  // Of files that aren't here nothing is known: the runner's age key is the usual one.
  const tool = runnerKeyTool([...new Set(keyed.map((one) => one.tool))]) ?? "SOPS";
  if (tool === "mixed") return lines;
  const { key, keyName } = ENCRYPTION_TOOLS[tool];
  if (key === "shared") {
    return [
      ...lines,
      `  the runner opens ${files.length === 1 ? "it" : "them"} with a copy of the ${tool} ${keyName}, which you gave \`opscrew provision\``,
    ];
  }
  const found = await runnerPublicKey(deps, plan, tool, services);
  return found === undefined ? lines : [...lines, ...publicKeyLines(found, keyed)];
}

/** The runner's lines in `status`: none on GitHub's machines; redacted. */
export async function runnerStatusLines(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: RunnerStatusServices = {},
): Promise<string[]> {
  const status = await readRunner(deps, plan, services);
  if (status === undefined) return [];
  const local = plan.environment?.runner === "local";
  const where = local ? "this computer" : (machineOf(plan) ?? "the server");
  const heading = `Self-hosted runner (${runnerLabel(plan)}, on ${where}):`;
  if ("unreadable" in status) {
    return [heading, deps.redactor.redact(`  OpsCrew could not read it. ${status.unreadable}`)];
  }
  const fix = await fixOf(deps.paths.root, plan);
  const state = !status.registered
    ? local
      ? `not running (start it with ${fix})`
      : `not registered (run ${fix})`
    : status.online
      ? "online"
      : `offline (${local ? `start it with ${fix}` : `check ${offlineCheck(plan)}, then run ${fix}`})`;
  const lines = [heading, `  ${state}`];
  if (status.version !== undefined) {
    lines.push(
      `  version ${status.version}${status.latest !== undefined ? ` (GitHub's newest: ${status.latest})` : ""}${status.behind === true ? `, over ${BEHIND_DAYS} days behind: run ${fix}` : ""}`,
    );
  }
  const files = decryptedFilesOf(plan);
  lines.push(...(await encryptedFileLines(deps, plan, services)));
  lines.push(
    files.length > 0 && status.visibility !== "private"
      ? `  repository: ${status.visibility}, which must be private when the runner decrypts ${listText(files)}: make it private, then replace the key and the secrets`
      : !onGitHub(plan.cicd) && status.visibility !== "private"
        ? `  repository: ${status.visibility}, which a self-hosted runner must not serve: make it private, or set environment.runner to github`
        : status.visibility === "public"
          ? status.forkPrApproval === SAFE_FORK_PR_POLICY
            ? "  repository: public; outside contributors' workflow runs need your approval"
            : `  repository: public, and outside contributors' workflow runs need no approval: run ${fix} to require it`
          : `  repository: ${status.visibility}`,
  );
  return lines.map((line) => deps.redactor.redact(line));
}
