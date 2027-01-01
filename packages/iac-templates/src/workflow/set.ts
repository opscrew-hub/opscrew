/**
 * A pipeline and the repository scripts it runs stand together (issue #749): each version's
 * scripts expect what that version's pipeline and other scripts did before them. This module tells
 * which files those are, from what a pipeline runs, on every Git host, and what a deploy pipeline
 * must do for the server to be set up as the plan says.
 */
import { listText } from "@opscrew/core";
import {
  APP_SERVER,
  appCopyServers,
  type DeployPlan,
  isCloudTarget,
  linuxGsmOf,
  poolerName,
  postgresPooler,
  secretsOnServer,
} from "@opscrew/plan-schema";
import { enabledServices } from "../catalog";
import { additionsPath } from "../edge";
import { usesSharedOriginHeader } from "../predicates";
import { renderRuntimeFiles, serverComposePath } from "../runtime";
import { companionsInOrder } from "../runtime/companions";
import { UNLOCK_SCRIPT } from "../runtime/crypt-paths";
import { ENCRYPTED_READER_FILE } from "../runtime/encrypted-reader";
import { servicesRunningOn, standbysOn } from "../runtime/move";
import { releaseCompanions } from "../runtime/release-companions";
import { runtimeDir } from "../runtime-dir";
import { isOwnSwarmPlan } from "../swarm/own";
import { tunnelMode } from "../tunnel";
import type { RenderedFile } from "../types";
import { appEnvFiles, serviceEnvFiles } from "./env-files";
import { PIPELINE_FACTS } from "./git-host-facts";
import { runtimeUploads, TUNNEL_DEPLOY_SECRETS } from "./index";
import { readSecretName, storeLine } from "./secret-store";
import { serverDeploySecrets } from "./servers";
import { DEPLOY_SECRETS, deploysInPlace, processServices } from "./shared";
import {
  ACTIVE_COPIES_NOTICE_PREFIX,
  ACTIVE_WORKERS_NOTICE_PREFIX,
  KEPT_START_SCRIPT,
  PREVIOUS_PROCESSES,
  steadyServices,
} from "./switch";

/**
 * A line that runs one of OpsCrew's scripts of the repository: a shell or Node.js, any options, and
 * the path, alone or in the checkout's folder (`$GITHUB_WORKSPACE/opscrew/…`).
 */
const RUNS_SCRIPT =
  /(?:^|[\s"'])(?:bash|sh|node)\s(?:[^#"']*\s)?["']?(?:\$\{?\w+\}?\/|\.\/)?(opscrew\/[\w./-]+\.(?:sh|mjs|cjs|js))(?![\w.])/g;

/**
 * Where a step starts OpsCrew's reader of encrypted files in a container (`encryptedReaderFunction`),
 * or names it because the step's script, which starts it, moved to a file (`moveLongRuns`).
 */
const STARTS_READER = new RegExp(
  `(?:source=\\$PWD/|^\\s*# It starts )(opscrew/[\\w./-]*${ENCRYPTED_READER_FILE.replaceAll(".", "\\.")})(?![\\w/-])`,
  "g",
);

/** True for a pipeline's own file (YAML), not a script or a settings file that goes with one. */
export function isPipelineFile(path: string): boolean {
  return /\.ya?ml$/.test(path);
}

/** The repository scripts of OpsCrew that the pipeline `text` runs, in order, without repeats. */
export function pipelineScripts(text: string): string[] {
  const paths = text
    .split("\n")
    .flatMap((line) => [
      ...(line.trimStart().startsWith("#") ? [] : line.matchAll(RUNS_SCRIPT)),
      ...line.matchAll(STARTS_READER),
    ])
    .map((match) => match[1] as string);
  return [...new Set(paths)];
}

/** The folder of the repository path `path`. */
const folderOf = (path: string) => path.slice(0, path.lastIndexOf("/"));

/** A pipeline and the files that stand with it. */
export interface PipelineSet {
  /** The pipeline's path. */
  pipeline: string;
  /** The pipeline, then every file of the folders of the scripts it runs. */
  files: RenderedFile[];
}

/**
 * Each pipeline among `files` with the files that stand with it: those in the folders of the
 * scripts it runs, so a script's settings and Git attributes beside it too.
 */
export function pipelineSets(files: readonly RenderedFile[]): PipelineSet[] {
  return files
    .filter((file) => file.template !== undefined && isPipelineFile(file.path))
    .map((pipeline) => {
      const folders = new Set(pipelineScripts(pipeline.content).map(folderOf));
      const beside = files.filter(
        (file) =>
          file !== pipeline && !isPipelineFile(file.path) && folders.has(folderOf(file.path)),
      );
      return { pipeline: pipeline.path, files: [pipeline, ...beside] };
    });
}

/** Something a deploy must do for what the plan sets up on the server or at a provider. */
interface DeployNeed {
  /** A text the pipeline or one of its scripts holds when it does it. */
  text: string;
  /** What it does, after "doesn't": `unlock the app's encrypted data before it starts`. */
  does: string;
}

/**
 * What `plan`'s deploy must do for the host plan, the infrastructure and `compose.yaml` to work with
 * it: a pipeline kept from before the plan had one of these would leave the app down.
 */
function deployNeeds(plan: DeployPlan, ctx: Pick<DeployState, "originTls">): DeployNeed[] {
  const secret = (name: string) => readSecretName(plan, name);
  const copies = appCopyServers(plan);
  const servers = (plan.servers ?? []).filter(
    ({ name, storage }) =>
      servicesRunningOn(plan, name).length > 0 ||
      standbysOn(plan, name).length > 0 ||
      copies.includes(name) ||
      storage !== undefined,
  );
  const { scaling } = plan;
  return [
    ...(secretsOnServer(plan)
      ? [
          {
            text: storeLine(plan),
            does: "read the deploy secrets on the app's own server (environment.secrets: server)",
          },
        ]
      : []),
    ...[...appEnvFiles(plan), ...serviceEnvFiles(enabledServices(plan))].map((env) => ({
      text: secret(env.secret),
      does: `write ${env.file}, which its containers read`,
    })),
    ...servers.map(({ name }) => ({
      text: secret(serverDeploySecrets(name).knownHosts),
      does: `deploy to the server ${name}`,
    })),
    ...(tunnelMode(plan) && !deploysInPlace(plan)
      ? [
          {
            text: secret(TUNNEL_DEPLOY_SECRETS.serviceTokenId),
            does: "reach the server through the Cloudflare Tunnel",
          },
        ]
      : []),
    ...(ctx.originTls && !tunnelMode(plan)
      ? [
          {
            text: secret(DEPLOY_SECRETS.originTls),
            does: "put the certificate Cloudflare asks for on the server",
          },
        ]
      : []),
    ...(usesSharedOriginHeader(plan) && !tunnelMode(plan)
      ? [
          {
            text: secret(DEPLOY_SECRETS.edgeOriginToken),
            does: "give the server the header its edge proves itself with",
          },
        ]
      : []),
    ...(plan.security.basicAuth !== undefined
      ? [
          {
            text: secret(DEPLOY_SECRETS.basicAuth),
            does: "put the site's login (security.basicAuth) on the server",
          },
        ]
      : []),
    ...(plan.dataEncryption !== undefined && PIPELINE_FACTS[plan.cicd.provider].unlocksData
      ? [{ text: UNLOCK_SCRIPT, does: "unlock the app's encrypted data before it starts" }]
      : []),
    ...(scaling?.crashLoopRollback !== undefined || scaling?.autoscale !== undefined
      ? [{ text: KEPT_START_SCRIPT, does: "keep the start script the scaling controllers run" }]
      : []),
    ...(scaling?.autoscale !== undefined
      ? [
          {
            text: ACTIVE_COPIES_NOTICE_PREFIX,
            does: "leave the copies the autoscaler stopped as they are",
          },
        ]
      : []),
    ...(scaling?.workerAutoscale !== undefined
      ? [
          {
            text: ACTIVE_WORKERS_NOTICE_PREFIX,
            does: "leave the workers the autoscaler stopped as they are",
          },
        ]
      : []),
  ];
}

/** What else than the plan decides what a deploy must do. */
export interface DeployState {
  /** The server is to serve the app's origin certificate. */
  originTls: boolean;
  /** The app has additions for its site ({@link additionsPath}). */
  additions: boolean;
}

/**
 * How the deploy with `text` (its pipeline and the scripts it runs, joined) falls short of `plan`,
 * each after "it": `doesn't start the worker mailer`, `still starts reports, which …`. Told by the
 * exact lines that name what the scripts start and copy, whose form is the same since OpsCrew
 * 0.2.14, on every Git host. Names are compared, not their order. Empty when it does all the plan
 * needs, and where the deploy only builds an image or OpsCrew's own run starts the app.
 */
export function deployShortfalls(plan: DeployPlan, text: string, state: DeployState): string[] {
  const onServer = isCloudTarget(plan.target) || plan.target.provider === "own";
  if (
    !onServer ||
    isOwnSwarmPlan(plan) ||
    linuxGsmOf(plan) !== undefined ||
    plan.environment?.previews !== undefined
  ) {
    return [];
  }
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  return [
    ...deployNeeds(plan, state)
      .filter((need) => !text.includes(need.text))
      .map(({ does }) => `doesn't ${does}`),
    ...startShortfalls(plan, lines),
    ...copyShortfalls(plan, lines, state),
  ];
}

const NAMES = "([\\w.-]+(?: [\\w.-]+)*)";
const PROCESS_LOOP = new RegExp(`^for service in ${NAMES}; do$`);
const COMPANION_LOOP = new RegExp(`^for _companion in ${NAMES}; do$`);
const SERVICES_START = new RegExp(`^docker compose up -d --no-deps --wait ${NAMES}$`);

/** The names in each of `lines` that `pattern` matches and `is` one of the lines looked for. */
function listsIn(
  lines: readonly string[],
  pattern: RegExp,
  is: (after: readonly string[]) => boolean = () => true,
): string[][] {
  return lines.flatMap((line, at) => {
    const names = pattern.exec(line)?.[1];
    return names === undefined || !is(lines.slice(at + 1, at + 5)) ? [] : [names.split(" ")];
  });
}

/** The end of the loop that notes the workers, in this version's start script and in earlier ones. */
const endsRecord = (line: string) =>
  line === `done > ${PREVIOUS_PROCESSES}.new` || line === `done > ${PREVIOUS_PROCESSES}`;

/** What the scripts start on each server against what the plan has there. */
function startShortfalls(plan: DeployPlan, lines: readonly string[]): string[] {
  const servers = [APP_SERVER, ...appCopyServers(plan)];
  const standbys = [APP_SERVER, ...(plan.servers ?? []).map(({ name }) => name)].flatMap((server) =>
    standbysOn(plan, server).map((standby) => [
      standby.name,
      ...(postgresPooler(standby) ? [poolerName(standby)] : []),
    ]),
  );
  return [
    // The loop that notes which workers ran before the switch: once in each start script with any.
    ...listShortfalls(
      servers.map((server) => processServices(plan, server)),
      listsIn(lines, PROCESS_LOOP, (after) => after.some(endsRecord)),
    ),
    ...listShortfalls(
      servers.map((server) => steadyServices(plan, server)),
      listsIn(lines, SERVICES_START),
      standbys,
    ),
    ...listShortfalls(
      [companionsInOrder(plan), releaseCompanions(plan)].map((all) => all.map(({ name }) => name)),
      listsIn(lines, COMPANION_LOOP, ([first = ""]) =>
        first.startsWith("if ! docker compose up -d "),
      ),
    ),
  ];
}

/**
 * How `found`, the lists of names the scripts start, differ from those the plan `wants`, one per
 * script; `also` may be there too.
 */
function listShortfalls(
  wants: readonly (readonly string[])[],
  found: readonly (readonly string[])[],
  also: readonly (readonly string[])[] = [],
): string[] {
  const key = (names: readonly string[]) => [...names].sort().join(" ");
  const [wanted, there] = [wants.filter((names) => names.length > 0).map(key), found.map(key)];
  const known = new Set([...wanted, ...also.map(key)]);
  if (wanted.every((one) => there.includes(one)) && there.every((one) => known.has(one))) return [];
  const [all, started] = [wants.flat(), found.flat()];
  const missing = [...new Set(all)].filter((name) => !started.includes(name));
  const gone = [...new Set(started)].filter((name) => ![...all, ...also.flat()].includes(name));
  if (missing.length + gone.length === 0) {
    return [`doesn't start ${listText([...new Set(all)])} on the servers the plan has them on`];
  }
  return [
    ...(missing.length === 0 ? [] : [`doesn't start ${listText(missing)}`]),
    ...(gone.length === 0 ? [] : [`still starts ${listText(gone)}, no longer in the plan`]),
  ];
}

/**
 * A line that copies runtime files to a server, over SSH or in place on the server itself: a script's,
 * or an item of a pipeline's list of commands, which YAML may quote.
 */
const COPIES = /^(?:- )?['"]?(?:scp|cp -r) /;

/** What the scripts copy to the servers against the runtime files the plan has. */
function copyShortfalls(plan: DeployPlan, lines: readonly string[], state: DeployState): string[] {
  const dir = `${runtimeDir(plan)}/`;
  const additions = additionsPath(plan);
  const copied = new Set(
    lines
      .filter((line) => COPIES.test(line))
      .flatMap((line) => line.split(/\s+/).map((word) => word.replace(/['"]/g, "")))
      .filter((word) => word.startsWith(dir) || word === additions),
  );
  const wanted = [
    `${dir}compose.yaml`,
    ...runtimeUploads(plan, undefined),
    ...(state.additions ? [additions] : []),
  ];
  const known = [
    ...wanted,
    // OpsCrew's agent, which the dashboard turns on, not the plan.
    `${dir}agent`,
    ...renderRuntimeFiles(plan).map(({ path }) => path),
    ...(plan.servers ?? []).map(({ name }) => serverComposePath(plan, name)),
  ];
  const missing = wanted.filter((path) => !copied.has(path));
  const gone = [...copied].filter(
    (path) => !known.some((file) => file === path || file.startsWith(`${path}/`)),
  );
  return [
    ...(missing.length === 0 ? [] : [`doesn't copy ${listText(missing)} to the server`]),
    ...(gone.length === 0 ? [] : [`still copies ${listText(gone)}, which the plan no longer has`]),
  ];
}
