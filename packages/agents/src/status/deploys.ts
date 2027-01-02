/**
 * What `status` shows of an environment's deploys (feature 019, FR-1913, US5 #4, US6 #1), read
 * when the command runs and never stored: the version it runs and the one before it, with their
 * commits from GitHub, and whether its deploys are paused (`OPSCREW_DEPLOY_PAUSED`, with this
 * computer's `rollback.json` when GitHub can't be read).
 */
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { errorText, isUserFacingError, OpsCrewError } from "@opscrew/core";
import { appDir } from "@opscrew/iac-templates";
import { type DeployPlan, isServerlessProvider, releasedByUser } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import { followsBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { runningImage } from "../localhost/plan";
import { appFolder } from "../localhost/services";
import { appImageOf } from "../promote/image";
import { followsRuns } from "../promote/platforms";
import type { PromoteGitHubApi } from "../promote/types";
import { readRollback } from "../rollback/record";
import type { VersionView } from "../rollback/types";
import { commitWords, describeImage, shortDigest, shortImage } from "../rollback/versions";
import { gitClient, githubClientFromToken, githubCoordinates } from "../shared";
import {
  type DeployPause,
  deployPauseOf,
  pinnedText,
  promoteWindowText,
  rotationWindowText,
} from "../shared/deploy-pause";
import { codeOf } from "../shared/errors";
import { ghcrPackage } from "../shared/github";
import { mayGoBack } from "../shared/running-release";
import { sections } from "../shared/server-output";
import { CONTROLLERS_READ_SNIPPET } from "./controllers";
import { type LastRelease, releasedDeploys } from "./released";
import { appServerCommand } from "./resources";
import type { ComponentStatusOptions } from "./run";
import type { SignedState } from "./signed";

/** The environment's deploys as `status` read them (`deploys` in `opscrew_status`'s data). */
export interface DeployState {
  /** The version it runs. */
  running?: VersionView;
  /** The version it ran before, where its deploy switches back to. */
  previous?: VersionView;
  /** Its entry in `OPSCREW_DEPLOY_PAUSED`; absent when its deploys are on. */
  paused?: DeployPause;
  /** How the last run of `opscrew release` or `opscrew rollback` stands, where the user releases it. */
  lastRelease?: LastRelease;
  /** The releases that the server picks up by itself, where the plan has them. */
  signed?: SignedState;
}

/**
 * Whether `status` read the components from the app's server: `not-read` before `verify` saw a
 * deploy, `failed` when the read failed or was refused.
 */
export type ComponentsRead = "read" | "not-read" | "failed";

/** The mark before each part of the server read's output. */
const MARK = "==opscrew-deploys:";

/** An image reference as the deploy writes it into `.env` (`APP_IMAGE=`). */
const IMAGE = /^[A-Za-z0-9._/:@-]+$/;

/** The digest of an image reference pinned by digest. */
const DIGEST = /@(sha256:[0-9a-f]{64})$/;

/** What the repository's GitHub can't be read without. */
const NO_TOKEN = "No GitHub token is available (set GITHUB_TOKEN or run `gh auth login`).";

/** The images a target holds: the one it runs and the one before, and since when it runs it. */
interface Held {
  running?: string;
  /** `null` where nothing keeps the one before, so it isn't spoken of. */
  previous?: string | null;
  /** When `.env` was written, at the switch (ISO 8601). */
  since?: string;
  /** Raw stdout of the server read (carries `.controllers/` sections for `controllerStatusReport`). */
  controllersOutput?: string;
}

/** The repository with the client the section reads it with. */
interface Repository {
  api: PromoteGitHubApi;
  owner: string;
  repo: string;
}

/** The app's image references as `.env` names them; `undefined` for anything else. */
function imageOf(value: string | undefined): string | undefined {
  const image = value?.trim();
  return image !== undefined && IMAGE.test(image) ? image : undefined;
}

/**
 * The fixed read-only command that prints the app's `.env` and `.env.previous` images and
 * `.env`'s modification time (seconds) in the app's folder, each after its mark; it exits 3 when
 * the folder is not there.
 */
export function deploysCommand(plan: DeployPlan): string {
  return [
    `cd ${appDir(plan)} 2> /dev/null || exit 3`,
    `echo '${MARK}running'`,
    "sed -n 's/^APP_IMAGE=//p' .env 2> /dev/null",
    `echo '${MARK}previous'`,
    "sed -n 's/^APP_IMAGE=//p' .env.previous 2> /dev/null",
    `echo '${MARK}since'`,
    "stat -c %Y .env 2> /dev/null",
    CONTROLLERS_READ_SNIPPET,
    "true",
  ].join("; ");
}

/**
 * The images on the app's server (a server OpsCrew created as `deploy`, the user's own through its
 * pinned admin login), with {@link deploysCommand}; audited without the address.
 * @throws OpsCrewError `COMMAND_FAILED` when the server can't be read, `PHASE_PRECONDITION` when
 * this computer has no login to it.
 */
async function serverImages(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions,
): Promise<Held> {
  const { remote, command } = await appServerCommand(
    deps,
    plan,
    options,
    deploysCommand(plan),
    "the versions on the server",
  );
  deps.reporter.step("Reading the versions on the server (read-only)");
  const result = await remote.run(command, { timeoutMs: 30_000 });
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "read the deployed versions (read-only)",
    target: plan.target.provider === "own" ? "own server" : "server",
    decision: "allow",
  });
  if (result.exitCode === 3) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The app's folder ${appDir(plan)} is not on the server, so no version of it runs there.`,
      { hint: "Run `opscrew verify`: it checks the app from the outside and says what fails." },
    );
  }
  if (result.exitCode !== 0 || !result.stdout.includes(MARK)) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not read the versions on the server over SSH (exit code ${result.exitCode}).`,
      {
        hint: "Check that the server is on and that this computer reaches it over SSH, then try again.",
      },
    );
  }
  const parts = sections(result.stdout, MARK);
  const seconds = parts.get("since")?.[0];
  const running = imageOf(parts.get("running")?.[0]);
  const previous = imageOf(parts.get("previous")?.[0]);
  return {
    ...(running !== undefined ? { running } : {}),
    ...(previous !== undefined ? { previous } : {}),
    ...(seconds !== undefined && /^\d+$/.test(seconds)
      ? { since: new Date(Number(seconds) * 1000).toISOString() }
      : {}),
    controllersOutput: result.stdout,
  };
}

/** The images in the app's folder on this computer, and `.env`'s modification time. */
async function localImages(deps: PhaseDeps, plan: DeployPlan): Promise<Held> {
  const folder = appFolder(deps.paths, plan);
  const running = imageOf(await runningImage(folder));
  const previous = imageOf(await runningImage(folder, ".env.previous"));
  return {
    ...(running !== undefined
      ? { running, since: (await stat(join(folder, ".env"))).mtime.toISOString() }
      : {}),
    ...(previous !== undefined ? { previous } : {}),
  };
}

/**
 * The images the user's Portainer runs, by the labels its deploy job gives them in GHCR:
 * `opscrew-<env>` and `opscrew-<env>-previous`.
 */
async function labelledImages(
  deps: PhaseDeps,
  plan: DeployPlan,
  github: Repository,
): Promise<Held> {
  const image = appImageOf(deps, plan, github);
  const label = `opscrew-${deps.paths.environment}`;
  const digestOf = (tag: string) =>
    image.github.taggedDigest(
      image.owner,
      ghcrPackage(image.repo, image.key),
      tag,
      image.credential,
    );
  const running = await digestOf(label);
  const previous = await digestOf(`${label}-previous`);
  return {
    ...(running !== undefined ? { running: `@${running}` } : {}),
    ...(previous !== undefined ? { previous: `@${previous}` } : {}),
  };
}

/** The repository with the section's client, or why GitHub can't be read. */
async function readRepository(
  deps: PhaseDeps,
  options: ComponentStatusOptions,
): Promise<Repository | { why: string }> {
  const given = options.services?.deploys;
  try {
    const api = given === undefined ? await githubClientFromToken(deps) : given;
    if (api === null || api === undefined) return { why: NO_TOKEN };
    const { owner, repo } = await githubCoordinates(gitClient(deps), deps.env);
    return { api, owner, repo };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return { why: errorText(error) };
  }
}

/** A version in a line: `<short commit> "<message>" (sha256:<12>)`, or what is known of it. */
function versionWords(image: string, view: VersionView | undefined): string {
  const short = shortImage(image);
  return view?.commit === undefined
    ? short
    : `${commitWords(view.commit, view.message)} (${short})`;
}

/**
 * True when its workflow deploys the environment on its own: every target but this computer
 * without the local runner, the user's own Docker Swarm (where only `opscrew provision` deploys),
 * and no mail server, which has no workflow, nor an app that the user releases (feature 123).
 */
export function deploysOnTheirOwn(plan: DeployPlan): boolean {
  if (releasedByUser(plan)) return false;
  if (plan.mailServer !== undefined) return false;
  if (plan.target.provider === "own" && plan.target.swarm === true) return false;
  return plan.target.provider !== "localhost" || plan.environment?.runner === "local";
}

/** True when a push to the environment's branch deploys it: not promoted, {@link deploysOnTheirOwn}. */
export function pushesDeploy(plan: DeployPlan): boolean {
  return followsBranch(plan) && deploysOnTheirOwn(plan);
}

/**
 * The pause's lines: on, a move's window, a credential rotation's (`rotation`, its words from
 * `rotationWindowText`), or a rollback's pin with how to resume, and when the environment runs
 * another image than the pinned one, that the rollback's run hasn't finished.
 */
function pauseLines(
  plan: DeployPlan,
  pause: DeployPause | undefined,
  flag: string,
  running: string | undefined,
  rotation: string | undefined,
): string[] {
  const branch = plan.cicd.branch;
  if (pause === undefined) {
    return [
      releasedByUser(plan)
        ? `  Deploys: yours, with \`opscrew release${flag}\``
        : `  Deploys: on${pushesDeploy(plan) ? ` (each push to ${branch} deploys)` : ""}`,
    ];
  }
  const since = formatUtc(pause.since);
  if (pause.reason === "postgres-rebuild")
    return [
      `  Paused since ${since} for the PostgreSQL rebuild. Run opscrew provision${flag} to continue.`,
    ];
  if (pause.reason === "move") {
    return [`  Paused since ${since} for a move's window: \`opscrew provision${flag}\` ends it.`];
  }
  if (pause.reason === "promote")
    return [`  Paused since ${since} for ${promoteWindowText(flag)}.`];
  if (pause.reason === "rotation") return [`  Paused since ${since} for ${rotation}.`];
  const resume = `\`opscrew rollback${flag} --resume\``;
  const lines = [
    pushesDeploy(plan)
      ? `  Paused since ${since}: ${pinnedText(pause)}. Run ${resume} when the fix is pushed (add --deploy to deploy ${branch}'s latest commit now).`
      : `  Paused since ${since}: ${pinnedText(pause)}. Run ${resume} to deploy forward again.`,
  ];
  if (running !== undefined && running !== pause.image) {
    lines.push(
      `  It runs ${shortDigest(running)}, not the pinned ${shortDigest(pause.image)}: the rollback's run hasn't finished.`,
    );
  }
  return lines;
}

/**
 * Where the versions are read: a site's in its own section (`site`); this computer's app folder
 * (`computer`); GHCR's `opscrew-<env>` and `-previous` labels (`labels`), in the user's Portainer
 * and on a server whose components were not read (`verify` has not seen a deploy yet); the server
 * (`server`) once its components were read, or before that when it has a crash-loop rollback
 * (`goesBack`), which leaves the labels as they were; nowhere (`unread`) when reading them failed or
 * was refused.
 */
function versionSource(
  plan: DeployPlan,
  components: ComponentsRead,
  goesBack: boolean,
): "site" | "computer" | "labels" | "server" | "unread" {
  const { provider } = plan.target;
  if (isServerlessProvider(provider)) return "site";
  if (provider === "localhost") return "computer";
  if (provider === "portainer") return "labels";
  // Its crash-loop rollback may have gone back from the labelled release (#557).
  if (components === "not-read") return goesBack ? "server" : "labels";
  return components === "read" ? "server" : "unread";
}

/**
 * The version the environment runs and the one before it, described, as lines: on a server, its
 * `.env` and `.env.previous` and `.env`'s time ({@link deploysCommand}); on this computer, the
 * same files in the app's folder; from GHCR's labels ({@link versionSource}), `opscrew-<env>` and
 * `-previous`. Each is described by its provenance (`describeImage`), else by its short digest;
 * each read that fails is a line that says why. `unread` names what GitHub, when it can't be read,
 * would have given: the versions themselves, or their commits.
 */
async function versionsSection(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions,
  github: Repository | { why: string },
  source: "computer" | "labels" | "server" | "unread",
  /** What was read from the server already, and what to say before the versions. */
  read: { given: Held | undefined; before: readonly string[] },
): Promise<{
  lines: string[];
  running?: VersionView;
  previous?: VersionView;
  unread?: string;
  controllersOutput?: string;
}> {
  if (source === "unread") {
    // The same login failed or was refused: no second connection, no second host-key question.
    return {
      lines: ["  OpsCrew did not read the versions, for the same reason as the components."],
    };
  }
  let held: Held;
  try {
    if (source === "labels") {
      if ("why" in github) return { lines: [], unread: "the versions" };
      held = await labelledImages(deps, plan, github);
    } else {
      held =
        source === "computer"
          ? await localImages(deps, plan)
          : (read.given ?? (await serverImages(deps, plan, options)));
    }
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return { lines: [`  OpsCrew could not read the versions. ${errorText(error)}`] };
  }
  if (held.running === undefined) {
    return {
      lines: [...read.before, "  Running: OpsCrew found no deployed version."],
      ...(held.controllersOutput === undefined
        ? {}
        : { controllersOutput: held.controllersOutput }),
    };
  }
  const views = new Map<string, VersionView>();
  for (const image of [held.running, held.previous]) {
    const digest = DIGEST.exec(image ?? "")?.[1];
    if (digest !== undefined) views.set(digest, { digest });
  }
  const notes: string[] = [];
  if (!("why" in github) && views.size > 0) {
    try {
      const image = appImageOf(deps, plan, github);
      for (const digest of views.keys()) {
        const described = await describeImage(deps, image, digest);
        if (described === undefined) continue;
        const { commit, message, builtAt } = described;
        views.set(digest, {
          digest,
          commit,
          ...(message !== undefined ? { message } : {}),
          builtAt,
        });
      }
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      notes.push(`  OpsCrew could not read their commits. ${errorText(error)}`);
    }
  }
  const viewOf = (image: string) => {
    const digest = DIGEST.exec(image)?.[1];
    return digest === undefined ? undefined : views.get(digest);
  };
  const running = viewOf(held.running);
  const previous = held.previous ? viewOf(held.previous) : undefined;
  const since = held.since === undefined ? "" : `, since ${formatUtc(held.since)}`;
  return {
    lines: [
      ...read.before,
      `  Running: ${versionWords(held.running, running)}${since}`,
      ...(held.previous === null
        ? []
        : [
            held.previous === undefined
              ? "  Before it: none kept"
              : `  Before it: ${versionWords(held.previous, previous)}`,
          ]),
      ...notes,
    ],
    ...(running !== undefined ? { running } : {}),
    ...(previous !== undefined ? { previous } : {}),
    ...("why" in github && views.size > 0 ? { unread: "their commits" } : {}),
    ...(held.controllersOutput === undefined ? {} : { controllersOutput: held.controllersOutput }),
  };
}

/** The last rollback this computer's `rollback.json` records, as a line; none without one. */
async function lastRollbackLines(deps: PhaseDeps): Promise<string[]> {
  const recorded = await readRollback(deps.paths);
  if (recorded === undefined) return [];
  const version =
    recorded.commit === undefined ? shortImage(recorded.digest) : recorded.commit.slice(0, 7);
  return [`  The last rollback on this computer: ${version} at ${formatUtc(recorded.at)}.`];
}

/**
 * The pause's lines ({@link pauseLines}), read from GitHub (`deployPauseOf`): a token GitHub
 * refuses the variable (no Variables: Read) is a line saying the pause is unknown, never "on";
 * another refusal says why, with the last rollback this computer's `rollback.json` records,
 * never as the pause.
 */
async function pauseSection(
  deps: PhaseDeps,
  plan: DeployPlan,
  github: Repository,
  running: string | undefined,
): Promise<{ lines: string[]; paused?: DeployPause }> {
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  try {
    const paused = await deployPauseOf(github, plan);
    const rotation =
      paused?.reason === "rotation"
        ? await rotationWindowText(deps, plan, flag, paused.hash, paused.restore)
        : undefined;
    return {
      lines: pauseLines(plan, paused, flag, running, rotation),
      ...(paused !== undefined ? { paused } : {}),
    };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    if (codeOf(error).startsWith("CREDENTIALS_")) {
      return {
        lines: [
          "  Deploys: OpsCrew can't tell whether they're paused: the GitHub token can't read repository variables (Variables: Read).",
        ],
      };
    }
    return {
      lines: [
        `  OpsCrew could not read whether deploys are paused. ${errorText(error)}`,
        ...(await lastRollbackLines(deps)),
      ],
    };
  }
}

/**
 * The deploys' section of `status` (FR-1913), redacted, with what it read (`deploys` in
 * `opscrew_status`'s data, US6 #1):
 * - the version running and the one before ({@link versionsSection}); a site's are in its own
 *   section (`siteStatusReport`);
 * - whether its deploys are paused ({@link pauseSection}); on this computer only with the local
 *   runner, since nothing else deploys it on its own.
 *
 * When GitHub can't be read, one line names what it would have given (the versions or their
 * commits, and whether deploys are paused) and why, followed by the last rollback this computer's
 * `rollback.json` records. `options.check` runs first, as for the components, and stops every
 * read when it fails. When the components were not read from the app's server (`components`), the
 * server is not read: before `verify` saw a deploy (`not-read`), GHCR's labels name the versions;
 * a read that failed or was refused (`failed`) is not tried again. The pause is read either way.
 */
export async function deployStateReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions & { check?: () => Promise<void> } = {},
  components: ComponentsRead = "read",
): Promise<{ lines: string[]; deploys?: DeployState; controllersOutput?: string }> {
  if (releasedByUser(plan)) return releasedStateReport(deps, plan, options, components);
  const early = components === "not-read" && (await mayGoBack(deps.paths, plan));
  let source = versionSource(plan, components, early);
  let allowed = true;
  try {
    await options.check?.();
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    allowed = false;
  }
  // Before the first `verify`, the labels name the versions when the server can't be asked.
  let given: Held | undefined;
  let before: string[] = [];
  if (allowed && early && source === "server") {
    try {
      given = await serverImages(deps, plan, options);
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      source = "labels";
      before = [
        `  These are the versions its last healthy deploys labelled: OpsCrew could not ask the server, whose crash-loop rollback may have gone back since. ${errorText(error)}`,
      ];
    }
  }
  const where =
    source === "computer"
      ? "this computer and GitHub"
      : source === "site" || source === "labels"
        ? "GitHub"
        : plan.target.provider === "own"
          ? "your server and GitHub"
          : "the server and GitHub";
  const head = `Deploys (read from ${where} now):`;
  if (!allowed) {
    return { lines: [head, "  OpsCrew did not read them, for the same reason as the components."] };
  }
  const github = await readRepository(deps, options);
  const versions =
    source === "site"
      ? { lines: [] }
      : await versionsSection(deps, plan, options, github, source, { before, given });
  const deploys: DeployState = {
    ...(versions.running !== undefined ? { running: versions.running } : {}),
    ...(versions.previous !== undefined ? { previous: versions.previous } : {}),
  };
  const lines = [head, ...versions.lines];
  const pauses = deploysOnTheirOwn(plan);
  if ("why" in github) {
    const unread = [
      ...("unread" in versions && versions.unread !== undefined ? [versions.unread] : []),
      ...(pauses ? ["whether deploys are paused"] : []),
    ];
    if (unread.length > 0) {
      lines.push(`  OpsCrew could not read ${unread.join(" or ")} from GitHub. ${github.why}`);
    }
    if (pauses) lines.push(...(await lastRollbackLines(deps)));
  } else if (pauses) {
    const pause = await pauseSection(deps, plan, github, versions.running?.digest);
    lines.push(...pause.lines);
    if (pause.paused !== undefined) deploys.paused = pause.paused;
  }
  const controllersOutput =
    "controllersOutput" in versions ? versions.controllersOutput : undefined;
  return {
    lines: lines.map((line) => deps.redactor.redact(line)),
    deploys,
    ...(controllersOutput === undefined ? {} : { controllersOutput }),
  };
}

/** {@link deployStateReport} where the user releases the app (feature 123). */
async function releasedStateReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions & { check?: () => Promise<void> },
  components: ComponentsRead,
): Promise<{ lines: string[]; deploys?: DeployState }> {
  const head = "Deploys (read from the server now):";
  const allowed = await (options.check?.() ?? Promise.resolve()).then(
    () => true,
    (error: unknown) => {
      if (!isUserFacingError(error)) throw error;
      return false;
    },
  );
  if (!allowed || components === "failed") {
    return { lines: [head, "  OpsCrew did not read them, for the same reason as the components."] };
  }
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const { lines, ...deploys } = await releasedDeploys(deps, plan, flag, options.services);
  return { lines: [head, ...lines].map((line) => deps.redactor.redact(line)), deploys };
}

/** Whether the deploys of an app in the user's cluster are paused: only a pause on GitHub can be. */
export async function clusterPauseReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions,
  /** The image the cluster runs. */
  running: string | undefined,
): Promise<{ lines: string[]; deploys?: DeployState }> {
  if (!followsRuns(plan)) return { lines: pauseLines(plan, undefined, "", running, undefined) };
  const github = await readRepository(deps, options);
  if ("why" in github) {
    return {
      lines: [
        deps.redactor.redact(
          `  OpsCrew could not read whether deploys are paused from GitHub. ${github.why}`,
        ),
      ],
    };
  }
  const { lines, paused } = await pauseSection(deps, plan, github, running);
  return {
    lines: lines.map((line) => deps.redactor.redact(line)),
    ...(paused !== undefined ? { deploys: { paused } } : {}),
  };
}

/**
 * The deploys' section of an app on the user's own Docker Swarm, which runs `running` (its image as
 * the manager named it): only the user's `opscrew provision` deploys it, so there is no pause and
 * no kept version before it.
 */
export async function ownSwarmDeploysReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions,
  running: string | undefined,
): Promise<{ lines: string[]; deploys: DeployState }> {
  const github = await readRepository(deps, options);
  const given: Held = { ...(running === undefined ? {} : { running }), previous: null };
  const versions = await versionsSection(deps, plan, options, github, "server", {
    given,
    before: [],
  });
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  return {
    lines: [
      "Deploys (read from your Swarm manager and GitHub now):",
      ...versions.lines,
      ...("why" in github && versions.unread !== undefined
        ? [`  OpsCrew could not read ${versions.unread} from GitHub. ${github.why}`]
        : []),
      `  A push deploys nothing by itself: \`opscrew provision${flag}\` puts the newest version the deploy workflow built live.`,
    ].map((line) => deps.redactor.redact(line)),
    deploys: versions.running === undefined ? {} : { running: versions.running },
  };
}
