/**
 * A pipeline and the repository scripts it runs stand together (issue #749): each version's
 * scripts expect what that version's pipeline and other scripts did before them. This module tells
 * which files those are, from what a pipeline runs, on every Git host, and what a deploy pipeline
 * must do for the server to be set up as the plan says.
 */
import { appCopyServers, type DeployPlan, isCloudTarget, linuxGsmOf } from "@opscrew/plan-schema";
import { usesSharedOriginHeader } from "../predicates";
import { UNLOCK_SCRIPT } from "../runtime/crypt-paths";
import { servicesRunningOn, standbysOn } from "../runtime/move";
import { enabledServices } from "../runtime/services";
import { isOwnSwarmPlan } from "../swarm/own";
import { tunnelMode } from "../tunnel";
import type { RenderedFile } from "../types";
import { appEnvFiles, serviceEnvFiles } from "./env-files";
import { TUNNEL_DEPLOY_SECRETS } from "./index";
import { serverDeploySecrets } from "./servers";
import { DEPLOY_SECRETS, deploySecretName, deploysInPlace } from "./shared";
import {
  ACTIVE_COPIES_NOTICE_PREFIX,
  ACTIVE_WORKERS_NOTICE_PREFIX,
  KEPT_START_SCRIPT,
} from "./switch";

/**
 * A line that runs one of OpsCrew's scripts of the repository: a shell or Node.js, any options, and
 * the path, alone or in the checkout's folder (`$GITHUB_WORKSPACE/opscrew/…`).
 */
const RUNS_SCRIPT =
  /(?:^|[\s"'])(?:bash|sh|node)\s(?:[^#"']*\s)?["']?(?:\$\{?\w+\}?\/|\.\/)?(opscrew\/[\w./-]+\.(?:sh|mjs|cjs|js))(?![\w.])/g;

/** True for a pipeline's own file (YAML), not a script or a settings file that goes with one. */
export function isPipelineFile(path: string): boolean {
  return /\.ya?ml$/.test(path);
}

/** The repository scripts of OpsCrew that the pipeline `text` runs, in order, without repeats. */
export function pipelineScripts(text: string): string[] {
  const paths = text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .flatMap((line) => [...line.matchAll(RUNS_SCRIPT)].map((match) => match[1] as string));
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
export interface DeployNeed {
  /** A text the pipeline or one of its scripts holds when it does it. */
  text: string;
  /** What it does, after "doesn't": `unlock the app's encrypted data before it starts`. */
  does: string;
}

/**
 * What `plan`'s deploy must do for the host plan, the infrastructure and `compose.yaml` to work with
 * it, on every Git host: a pipeline kept from before the plan had one of these would leave the app
 * down. Empty where the deploy only builds an image or OpsCrew's own run starts the app.
 */
export function deployNeeds(plan: DeployPlan, ctx: { originTls: boolean }): DeployNeed[] {
  const onServer = isCloudTarget(plan.target) || plan.target.provider === "own";
  if (
    !onServer ||
    isOwnSwarmPlan(plan) ||
    linuxGsmOf(plan) !== undefined ||
    plan.environment?.previews !== undefined
  ) {
    return [];
  }
  const secret = (name: string) => deploySecretName(plan, name);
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
    ...[...appEnvFiles(plan), ...serviceEnvFiles(enabledServices(plan))].map((env) => ({
      text: secret(env.secret),
      does: `write ${env.file}, which compose.yaml reads`,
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
    ...(plan.dataEncryption !== undefined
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
