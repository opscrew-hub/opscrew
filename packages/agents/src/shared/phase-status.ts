import { PHASES, type PhaseName } from "@opscrew/contracts";
import { isUserFacingError, type PhaseRecord } from "@opscrew/core";
import {
  type DeployPlan,
  isManagedCloudTarget,
  isServerlessProvider,
  onGitHub,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { deploySentence, healthTimeoutSentence, releaseTimeoutSentence } from "../design/strategy";
import { signingPublicLog } from "../interview/questions";
import { isCloudHost } from "./managed-cloud";

/** Phases shown only once they ran: a move to another provider and the Portainer add-on. */
const OPTIONAL_PHASES: readonly PhaseName[] = ["retarget", "portainer"];

/**
 * The phase table of `opscrew status` and `opscrew_status`: one line per phase with its result,
 * time and summary, or "not run". A move and the Portainer add-on have a line only once they ran.
 */
export function phaseStatusLines(phases: Partial<Record<PhaseName, PhaseRecord>>): string[] {
  const width = Math.max(...PHASES.map((phase) => phase.length));
  return PHASES.flatMap((phase) => {
    const record = phases[phase];
    const name = phase.padEnd(width);
    if (record === undefined) return OPTIONAL_PHASES.includes(phase) ? [] : [`  ${name}  not run`];
    const summary = record.summary === undefined ? "" : `  ${record.summary}`;
    return [`  ${name}  ${record.status.padEnd(7)}  ${record.at}${summary}`];
  });
}

/**
 * The build and deploy lines of design and status (CLI and MCP): who builds the image and how a
 * new version replaces the running one, each with its reason (the builder line once design chose
 * one). `designed` is what design chose for the server, so a strategy the user set in `plan.yaml`
 * reads as theirs; without it the plan's own settings are taken as design's. None for a mail
 * server, which nothing is built for or deployed to.
 */
export function buildStatusLines(
  plan: Pick<DeployPlan, "app" | "deploy" | "mailServer">,
  designed: Pick<DeployPlan["deploy"], "strategy" | "reason"> = plan.deploy,
): string[] {
  if (plan.mailServer !== undefined) return [];
  const { build } = plan.app;
  const { deploy } = plan;
  const timeouts = [
    healthTimeoutSentence(deploy, plan.app.healthCheck),
    releaseTimeoutSentence(plan),
  ];
  return [
    ...(build === undefined ? [] : [`Image builder: ${build.builder}. ${build.reason}`]),
    `Deploys: ${deploy.strategy}. ${deploySentence(deploy, designed)}`.trimEnd(),
    ...timeouts.filter((sentence) => sentence !== undefined),
  ];
}

/**
 * The supply-chain lines of design and status (CLI and MCP): image signing, deploy tags and image
 * retention, each with what it does and the `opscrew/plan.yaml` setting that changes it. Signing,
 * on or off, says what it makes public for a private repository (FR-1219). None for a mail server,
 * which has no image of its own.
 */
export function supplyChainLines(
  plan: Pick<DeployPlan, "supplyChain" | "cicd" | "mailServer">,
): string[] {
  if (plan.mailServer !== undefined) return [];
  const { deployTags, imageRetention } = plan.cicd;
  const publicLog = signingPublicLog(undefined);
  const github = onGitHub(plan.cicd);
  return [
    !github
      ? plan.supplyChain.sign
        ? "Image signing: NOT done, although supplyChain.sign is true. It works only for a repository on GitHub."
        : "Image signing: off. It works only for a repository on GitHub."
      : plan.supplyChain.sign
        ? `Image signing: on. Each image gets a keyless cosign signature. ${publicLog}`
        : `Image signing: off (the default). Set supplyChain.sign: true in opscrew/plan.yaml to sign each image with cosign. ${publicLog}`,
    !github
      ? deployTags.enabled
        ? "Deploy tags: not made, although cicd.deployTags.enabled is true. They work only for a repository on GitHub."
        : "Deploy tags: off. They work only for a repository on GitHub."
      : deployTags.enabled
        ? `Deploy tags: on. Each healthy deploy tags its commit deploy-<UTC time>${deployTags.release ? " and gets a GitHub Release naming the image digest" : ""}.`
        : "Deploy tags: off (the default). Set cicd.deployTags.enabled: true in opscrew/plan.yaml to tag each healthy deploy.",
    imageRetention.enabled
      ? `Image retention: keeps the newest ${imageRetention.keep} deployed images in GitHub's container registry, never the running or the previous one (cicd.imageRetention in opscrew/plan.yaml).`
      : "Image retention: off. Every deployed image stays in GitHub's container registry (cicd.imageRetention in opscrew/plan.yaml).",
  ];
}

/**
 * The image and deploy lines of `status` (CLI and MCP), for an app OpsCrew's own deploy runs: none
 * for a site without a server, whose version is shown instead, nor for an app on AWS, Azure or
 * Google Cloud, whose deploy is the cloud's.
 */
export function imageStatusLines(plan: DeployPlan): string[] {
  if (isServerlessProvider(plan.target.provider)) return [];
  if (isManagedCloudTarget(plan.target) && !isCloudHost(plan)) return [];
  // No workflow of OpsCrew's builds the image of an app in the user's cluster yet.
  if (plan.target.provider === "kubernetes") return buildStatusLines(plan);
  return [...buildStatusLines(plan), ...supplyChainLines(plan)];
}

/**
 * Runs `run` as `phase`. When it throws, the phase is recorded as failed with the redacted
 * user-facing message (at most 300 characters; "unexpected error" for any other error) and the
 * error is thrown again: a failed write of the state never hides it.
 */
export async function runPhase<T>(
  deps: Pick<PhaseDeps, "state" | "redactor">,
  phase: PhaseName,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const reason = isUserFacingError(error)
      ? deps.redactor.redact(error.message).slice(0, 300)
      : "unexpected error";
    await deps.state.markPhase(phase, "failed", reason).catch(() => undefined);
    throw error;
  }
}
