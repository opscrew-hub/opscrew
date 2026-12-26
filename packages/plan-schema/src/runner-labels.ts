import { z } from "zod";

/** The most labels of the user's own a Bitbucket runner takes (Atlassian's limit). */
export const MAX_RUNNER_LABELS = 10;
/** OpsCrew's own limit: Atlassian documents none. */
export const MAX_RUNNER_LABEL_LENGTH = 50;

/** The labels Bitbucket gives a runner itself. */
const BITBUCKET_LABELS: readonly string[] = [
  "self.hosted",
  "linux",
  "linux.arm64",
  "linux.shell",
  "windows",
  "macos",
];

const LABEL = /^[a-z0-9]+(?:\.[a-z0-9]+)*$/;

/** Why `label` can't be one of `cicd.runnerLabels`; undefined when it can. */
function labelProblem(label: string): string | undefined {
  if (label === "linux.shell") {
    return "can't be linux.shell: OpsCrew's steps need a Linux Docker runner, since a shell runner runs them on the machine itself and leaves files behind; register a Linux Docker runner and name a label you gave it";
  }
  if (label === "windows" || label === "macos") {
    return `can't be ${label}: OpsCrew's steps need a Linux Docker runner; register one and name a label you gave it`;
  }
  if (BITBUCKET_LABELS.includes(label)) {
    return `can't be ${label}: OpsCrew adds that label itself; name one you gave your runner`;
  }
  if (label.length > MAX_RUNNER_LABEL_LENGTH || !LABEL.test(label)) {
    return `must be 1-${MAX_RUNNER_LABEL_LENGTH} lower-case letters and digits, with single dots between them (such as home or home.shop): a label you gave your Bitbucket runner`;
  }
  return undefined;
}

/**
 * Bitbucket Pipelines only (`cicd.runnerLabels`): labels the user gave their own Linux Docker
 * runner. Every step then runs on a runner that has all of them.
 */
export const RunnerLabelsSchema = z
  .array(
    z.string().superRefine((label, ctx) => {
      const message = labelProblem(label);
      if (message !== undefined) ctx.addIssue({ code: "custom", message });
    }),
  )
  .min(1)
  .max(MAX_RUNNER_LABELS)
  .superRefine((labels, ctx) => {
    if (new Set(labels).size !== labels.length) {
      ctx.addIssue({ code: "custom", message: "must name each label once" });
    }
  });

/**
 * The `cicd` field that names a machine of the user's own to deploy from, on the Git hosts OpsCrew
 * installs no runner for (`environment.runner` stays `github` there); undefined on the others.
 */
export function ownMachineField(provider: string | undefined): "pool" | "runnerLabels" | undefined {
  if (provider === "azure-pipelines") return "pool";
  return provider === "bitbucket-pipelines" ? "runnerLabels" : undefined;
}

/** The parts of a plan {@link runsOnOwnMachine} reads. */
export interface DeployMachineFields {
  cicd?: { provider?: string; pool?: string; runnerLabels?: readonly string[] };
  environment?: { runner?: string };
}

/**
 * Whether the plan's deploys run on a machine of the user's: OpsCrew's runner on the server or on
 * a runner machine (`environment.runner`), an agent pool of theirs (`cicd.pool`, Azure Pipelines)
 * or a Bitbucket runner of theirs (`cicd.runnerLabels`). False for the Git host's own machines,
 * which reach a server only from the internet.
 */
export function runsOnOwnMachine({ cicd, environment }: DeployMachineFields): boolean {
  if ((environment?.runner ?? "github") !== "github") return true;
  const field = ownMachineField(cicd?.provider);
  return field !== undefined && cicd?.[field] !== undefined;
}
