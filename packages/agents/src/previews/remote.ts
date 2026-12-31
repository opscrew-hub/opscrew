/**
 * The preview server's command, `/srv/apps/<app>/bin/opscrew-preview`
 * (specs/022-preview-environments/contracts/opscrew-preview.md), as `opscrew preview …` runs it:
 * as `deploy` with the environment's deploy key and the pinned host key, the request as its
 * arguments. Its last line, `opscrew-preview: <state> <detail>`, is checked with zod.
 *
 * On a Docker Swarm in the user's Portainer (feature 113) the same command runs in the preview
 * gate's runner, through Portainer with the user's own token: no SSH, and not the token GitHub has.
 */
import { type PortainerClient, runInPreviewGate } from "@opscrew/connector-portainer";
import { previewCommand, swarmPreviewCommand } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import {
  hasPreviewGate,
  PREVIEW_GATE_RUNNER_SERVICE,
  previewGateStackName,
  SWARM_PREVIEW_HELPER_PATH,
} from "@opscrew/iac-templates";
import type { DeployPlan, Previews } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { isOwnSwarmPlan } from "../own/swarm";
import { requirePortainerConnection, requirePortainerToken } from "../provision/portainer";
import type { ProvisionServices } from "../provision/types";
import { portainerClientFor } from "../shared";
import { connectOwnServer } from "../shared/own-server";
import { deployShell } from "../status/certificates";
import { previewServer } from "./host";

/** The fakes `opscrew preview …` takes in tests: the deploy user's shell, and Portainer. */
export type PreviewServices = Pick<ProvisionServices, "remote" | "portainer">;

/** A preview's state in the command's `list`; `removing` only on a Docker Swarm. */
export const PreviewStateSchema = z.enum(["running", "seed-failed", "failed", "removing"]);

/** The command's last line: its state and detail (the contract's table). */
const ReplySchema = z.object({
  state: z.enum([
    "running",
    "removed",
    "removing",
    "listed",
    "refused",
    "cap",
    "failed",
    "seed-failed",
    "busy",
  ]),
  detail: z.string().regex(/^\S+$/),
});

/** What the command answered: its exit code, its lines before its last line, and that line. */
export interface PreviewReply {
  exitCode: number;
  lines: string[];
  reply: z.infer<typeof ReplySchema>;
}

/** A pull request number the command accepts (`^[1-9][0-9]{0,5}$`). */
export const PREVIEW_NUMBER = /^[1-9][0-9]{0,5}$/;

/** The previews of `plan`'s environment, or a refusal when it is no preview environment. */
export function requirePreviews(plan: DeployPlan, environment: string, command: string): Previews {
  const previews = plan.environment?.previews;
  if (previews !== undefined) return previews;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `The ${environment} environment has no previews: \`${command}\` works on a preview environment. Nothing was changed.`,
    {
      hint: "Name the preview environment with --env (`opscrew env list` shows it), or add one with `opscrew env add preview --previews`.",
    },
  );
}

/**
 * `text` as a pull request number the preview command accepts.
 * @throws OpsCrewError `INVALID_INPUT` for anything else.
 */
export function previewNumber(text: string): number {
  if (PREVIEW_NUMBER.test(text)) return Number(text);
  throw new OpsCrewError(
    "INVALID_INPUT",
    `"${text}" is not a pull request number. Nothing was changed.`,
    { hint: "Give the number of the pull request, for example 42 for pr-42." },
  );
}

/**
 * The deploy user's shell on the preview server, with the environment's deploy key; on another
 * environment's server, with that environment's address, deploy key and pinned host key
 * (`previewServer`). On a Docker Swarm in the user's Portainer, the preview gate's runner.
 * @throws OpsCrewError `PHASE_PRECONDITION` when this computer has no address or deploy key.
 */
export async function previewShell(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: PreviewServices = {},
): Promise<RemoteExec> {
  if (hasPreviewGate(plan)) return gateShell(deps, plan, services);
  const server = await previewServer(deps, plan);
  if (isOwnSwarmPlan(server.plan) && services.remote === undefined) {
    const session = await connectOwnServer(server.deps);
    return session.remote;
  }
  const remote = await deployShell(server.deps, server.plan, services);
  if (remote !== undefined) return remote;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    "OpsCrew has no SSH login to the preview server on this computer (its address or the environment's deploy key is missing), so it could not reach the previews.",
    {
      hint: `Run the command on the computer that ran \`opscrew provision${await flagOf(deps)}\`, or run that command here first.`,
    },
  );
}

/** The user's Portainer with `plan`'s preview gate, with the user's own token. */
export async function previewGatePortainer(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: PreviewServices = {},
): Promise<{ client: PortainerClient; environmentId: number }> {
  const connection = await requirePortainerConnection(deps, plan);
  const client = portainerClientFor(deps, {
    connection,
    token: requirePortainerToken(deps),
    client: services.portainer?.client,
  });
  return { client, environmentId: connection.environmentId };
}

/** The runner of `plan`'s preview gate, reached through Portainer with the user's own token. */
async function gateShell(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: PreviewServices,
): Promise<RemoteExec> {
  const { client, environmentId } = await previewGatePortainer(deps, plan, services);
  return {
    host: "preview gate",
    run: async (command, options) => {
      const ran = await runInPreviewGate(client, environmentId, plan.app.name, {
        // Fixed words and a checked number (`runPreviewCommand`): no shell reads them.
        command: command.split(" "),
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      });
      if (ran !== undefined) return { exitCode: ran.exitCode, stdout: ran.output, stderr: "" };
      const stack = previewGateStackName(plan.app.name);
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `The preview gate isn't running in your Portainer (service ${PREVIEW_GATE_RUNNER_SERVICE} of the stack ${stack}), so OpsCrew could not reach the previews.`,
        {
          hint: `Look at the stack ${stack} in Portainer, or run \`opscrew provision${await flagOf(deps)}\`: it sets the gate up again.`,
        },
      );
    },
  };
}

/** The preview command of `plan` where {@link previewShell} runs it, with its app's name. */
export function previewCommandOf(plan: DeployPlan): string {
  const app = plan.app.name;
  if (hasPreviewGate(plan)) return `${SWARM_PREVIEW_HELPER_PATH} ${app}`;
  return isOwnSwarmPlan(plan) ? swarmPreviewCommand(app) : previewCommand(app);
}

/** Where `plan`'s previews are kept, as the preview commands say it. */
export function previewPlace(plan: DeployPlan): string {
  return hasPreviewGate(plan) ? "preview gate" : "preview server";
}

/**
 * Runs the preview command with `request` (`list`, `logs <n>` or `down <n>`, fixed words and a
 * checked number) over `remote`, and reads its last line. `timeoutMs` bounds the run.
 * @throws OpsCrewError `COMMAND_FAILED` when the server does not answer, or the command is not
 * there or answers without the contract's last line.
 */
export async function runPreviewCommand(
  deps: PhaseDeps,
  plan: DeployPlan,
  remote: RemoteExec,
  request: string,
  timeoutMs: number,
): Promise<PreviewReply> {
  const result = await remote.run(`${previewCommandOf(plan)} ${request}`, { timeoutMs });
  if (result.exitCode === 255 || result.timedOut === true) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "The preview server did not answer over SSH, so OpsCrew could not reach the previews.",
      { hint: `Check that it is on, then run \`opscrew status${await flagOf(deps)}\`.` },
    );
  }
  const lines = result.stdout.split(/\r?\n/).filter((line) => line.trim() !== "");
  const last = /^opscrew(?:-swarm)?-preview: (\S+) (\S+)$/.exec(lines.at(-1)?.trim() ?? "");
  const reply = ReplySchema.safeParse({ state: last?.[1], detail: last?.[2] });
  if (!reply.success) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The preview command on the ${hasPreviewGate(plan) ? "preview gate" : "server"} did not answer as OpsCrew expects (exit code ${result.exitCode}), so the previews' recipe there is missing or not the one OpsCrew installs.`,
      { hint: `Run \`opscrew provision${await flagOf(deps)}\`: it installs the recipe again.` },
    );
  }
  return { exitCode: result.exitCode, lines: lines.slice(0, -1), reply: reply.data };
}

/**
 * The plain error of an answer other than the one the request expects, after OpsCrew tried to
 * `what`: a lock held too long, or anything else the command said.
 */
export async function previewCommandFailed(
  deps: PhaseDeps,
  plan: DeployPlan,
  answer: PreviewReply,
  what: string,
): Promise<OpsCrewError> {
  const { reply, exitCode } = answer;
  if (reply.state === "busy") {
    return new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not ${what}: the preview was busy for ${reply.detail} seconds (a pull request's deploy may be running).`,
      { hint: "Wait until its preview job in GitHub Actions ends, then try again." },
    );
  }
  if (reply.state === "failed" && reply.detail === "remove") {
    return new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not ${what} completely: something of it is still in use there, such as a volume with its data.`,
      {
        hint: `The ${previewPlace(plan)} tries again every hour; \`opscrew preview list${await flagOf(deps)}\` shows whether it is gone.`,
      },
    );
  }
  if (reply.state === "failed" && reply.detail === "docker") {
    return new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not ${what}: Docker on the Swarm didn't answer, so OpsCrew can't tell what is there now.`,
      {
        hint: "Check on the Swarm's manager that Docker runs and the Swarm has a leader (`docker node ls`), then try again.",
      },
    );
  }
  return new OpsCrewError(
    "COMMAND_FAILED",
    `OpsCrew could not ${what}: the preview command answered "${reply.state} ${reply.detail}" (exit code ${exitCode}).`,
    {
      hint: `Run \`opscrew provision${await flagOf(deps)}\` to install the previews' recipe again, then try again.`,
    },
  );
}

/** The flags of the environment `deps.paths` belong to, for the commands an error names. */
function flagOf(deps: PhaseDeps): Promise<string> {
  return commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
}

/** The audit entry's target of the preview server: never its address. */
export function previewServerTarget(plan: DeployPlan): string {
  const host = plan.environment?.previews?.server?.environment;
  if (host !== undefined) return `${host}'s server`;
  if (hasPreviewGate(plan)) return "preview gate";
  return plan.target.provider === "own" ? "own server" : "server";
}
