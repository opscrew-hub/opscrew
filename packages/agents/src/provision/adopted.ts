/**
 * Provision of a server the user ordered in its provider's portal, which OpsCrew adopts and then
 * sets up as a server the user owns (ADR 0029, D14 and D15; T6313). Before the infrastructure plan,
 * a read only: the provider lists the account's servers, and the one the interview named must be
 * there, enabled, with a public IPv4 address and not tagged for another app; its addresses are
 * recorded (`.opscrew/server.json` → `adopted`) for the root's variables. The plan's approval names
 * the server and says it is never wiped. After the approval and before the apply: the adoption, by
 * the id the approved plan holds, never with a reinstall. The hand-off to the own-server flow is
 * the created server's (`handOffCreated`).
 */
import type {
  AdoptableServer,
  AdoptedServer as AdoptionResult,
  PhaseName,
  ServerAdoptionApi,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { type CreatedTarget, createdServerUnknown } from "../design/created";
import { vpsConnector } from "../providers";
import { stringOutput } from "../shared/engine";
import { credentialsMissing, hintOf, reasonOf } from "../shared/errors";
import { adoptsServers, readAdoptedServer, recordAdoptedServer } from "../shared/server-record";
import type { SavedPlan } from "./types";

/** The own target's `created` at a provider whose servers OpsCrew adopts; `undefined` otherwise. */
export function adoptedTarget(plan: Pick<DeployPlan, "target">): CreatedTarget | undefined {
  const created = plan.target.provider === "own" ? plan.target.created : undefined;
  return created !== undefined && adoptsServers(created.provider) ? created : undefined;
}

/**
 * Before the infrastructure plan of the server `plan` adopts, a read only: the provider lists the
 * account's servers, and the one the interview named (`.opscrew/server.json` → `adopted`) must be
 * there, enabled, with a public IPv4 address, and not tagged for another app; once the
 * infrastructure state holds a server (`outputs`' `server_id`), it must be that one. Its addresses
 * are recorded for the root's variables and registered with the redactor. With `approving` (a
 * saved plan's `--approve`), nothing is recorded: the IPv4 address must still be the one recorded
 * when the plan was made. Returns it as listed.
 * @throws OpsCrewError `PHASE_PRECONDITION` saying what is wrong, before anything changes;
 * `CREDENTIALS_MISSING` when the provider can't be reached.
 */
export async function requireAdoptableServer(
  deps: Pick<PhaseDeps, "paths" | "env" | "fetch" | "redactor" | "version" | "reporter">,
  input: {
    plan: DeployPlan;
    /** The infrastructure state's outputs; `undefined` without a state. */
    outputs: Readonly<Record<string, unknown>> | undefined;
    /** The provider's adoption API (default: its connector's). */
    adoption?: Pick<ServerAdoptionApi, "listAdoptable"> | undefined;
    /** True when a saved plan is applied (`--approve`): its addresses are the recorded ones. */
    approving: boolean;
    command: string;
  },
): Promise<AdoptableServer> {
  const created = adoptedTarget(input.plan);
  if (created === undefined) throw new Error("Only a server OpsCrew adopts is read.");
  const record = await readAdoptedServer(deps.paths);
  if (record === undefined) throw createdServerUnknown(created.provider);
  const { displayName, serverNoun, texts } = cloudProvider(created.provider);
  const console = texts.runbook.console;
  const app = input.plan.app.name;
  const id = record.serverId;
  const stop = (problem: string, hint: string) =>
    new OpsCrewError("PHASE_PRECONDITION", `${problem}. Nothing was changed.`, {
      hint: `${hint} Then run \`${input.command}\` again.`,
    });
  const known = stringOutput(input.outputs ?? {}, "server_id");
  if (known !== undefined && known !== id) {
    throw stop(
      `The infrastructure state holds the ${displayName} ${serverNoun} ${known} for ${app}, but your answers name ${serverNoun} ${id}, so OpsCrew stopped instead of adopting a second one`,
      `Answer \`opscrew interview\` with ${serverNoun} ${known} again, or release it first with \`opscrew destroy\`.`,
    );
  }
  const adoption = input.adoption ?? vpsConnector(created.provider, deps).adoption;
  if (adoption === undefined) throw credentialsMissing(created.provider);
  deps.reporter.step(`Reading the ${serverNoun}s of your ${displayName} account (read-only)`);
  const server = (await adoption.listAdoptable()).find((listed) => listed.id === id);
  if (server === undefined) {
    throw stop(
      `Your ${displayName} account has no ${serverNoun} with the id ${id}`,
      `Check the id in ${console}, where it is on the ${serverNoun}'s page, and answer it in \`opscrew interview\`.`,
    );
  }
  const named = `${serverNoun} ${id} (${server.name})`;
  if (server.claimedByApp !== undefined && server.claimedByApp !== app) {
    throw stop(
      `${displayName}'s ${named} is tagged for another OpsCrew app, ${server.claimedByApp}, so OpsCrew never adopts it for ${app}`,
      `Order a ${serverNoun} of its own for ${app} and answer its id in \`opscrew interview\`.`,
    );
  }
  if (server.disabled) {
    throw stop(
      `${displayName} lists ${named} as disabled, so OpsCrew can't adopt it`,
      `Check its state in ${console}.`,
    );
  }
  const { ipv4, ipv6 } = server;
  if (ipv4 === undefined) {
    throw stop(
      `${displayName} lists no public IPv4 address for ${named}, which OpsCrew sets it up at`,
      `Check its addresses in ${console}.`,
    );
  }
  for (const address of [ipv4, ipv6]) {
    if (address !== undefined) deps.redactor.addName(address, "server-address");
  }
  if (input.approving) {
    if (record.ipv4 === ipv4) return server;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The address of ${displayName}'s ${named} changed since the plan was saved, so OpsCrew applied nothing; plan again. Nothing was changed.`,
      {
        hint: `Run \`${input.command}\` to plan again, then approve the new plan.`,
      },
    );
  }
  const { ipv4: _ipv4, ipv6: _ipv6, ...answers } = record;
  await recordAdoptedServer(deps.paths, {
    ...answers,
    ipv4,
    ...(ipv6 === undefined ? {} : { ipv6 }),
  });
  return server;
}

const PlanJsonSchema = z.looseObject({
  resource_changes: z
    .array(
      z.looseObject({
        address: z.string(),
        change: z.looseObject({ actions: z.array(z.string()), after: z.unknown().optional() }),
      }),
    )
    .optional(),
});
const AdoptedInputSchema = z.looseObject({
  input: z.looseObject({
    provider: z.string(),
    server_id: z.string().regex(/^[1-9][0-9]*$/),
  }),
});

/** What `saved` adopts: the id of the server its plan creates the record of. */
interface PlannedAdoption {
  created: CreatedTarget;
  id: string;
}

/**
 * The server `saved` adopts for `plan`: the app's server record (`module.server.<serverResourceType>`)
 * the plan creates at a provider whose servers OpsCrew adopts, read from the plan's JSON; none for
 * any other plan, and once the state holds the record.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the plan creates the record but its JSON doesn't
 * say which server, so nothing is adopted or applied.
 */
function plannedAdoption(
  plan: Pick<DeployPlan, "target">,
  saved: Pick<SavedPlan, "changes" | "planJson">,
  command: string,
): PlannedAdoption | undefined {
  const created = adoptedTarget(plan);
  if (created === undefined) return undefined;
  const address = `module.server.${cloudProvider(created.provider).terraform.serverResourceType}`;
  const creates = saved.changes.some(
    (change) => change.address === address && change.action === "create",
  );
  if (!creates) return undefined;
  const json = PlanJsonSchema.safeParse(saved.planJson);
  const change = (json.success ? (json.data.resource_changes ?? []) : []).find(
    (resource) => resource.address === address,
  );
  const after = AdoptedInputSchema.safeParse(change?.change.after);
  if (!after.success || after.data.input.provider !== created.provider) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The plan records the ${cloudProvider(created.provider).serverNoun} you ordered, but its JSON doesn't say which one, so OpsCrew adopts and applies nothing. Nothing was changed.`,
      { hint: `Run \`${command}\` to plan again, then approve the new plan.` },
    );
  }
  return { created, id: after.data.input.server_id };
}

/**
 * The approval's lines for the server `saved` adopts: which one, that it is tagged for the app once
 * approved, never wiped or reinstalled, and set up over SSH after the next approval. None for any
 * other plan.
 */
export function adoptionNotes(
  plan: Pick<DeployPlan, "target" | "app">,
  saved: Pick<SavedPlan, "changes" | "planJson">,
  command: string,
): string[] {
  const planned = plannedAdoption(plan, saved, command);
  if (planned === undefined) return [];
  const { displayName, serverNoun, texts } = cloudProvider(planned.created.provider);
  return [
    `This adopts the ${displayName} ${serverNoun} ${planned.id} you ordered: once you approve, OpsCrew tags it for ${plan.app.name} in ${texts.runbook.console} and applies its firewall. It never wipes or reinstalls the ${serverNoun}: what is on its disk stays. OpsCrew then sets it up over SSH as root, after the next approval.`,
  ];
}

/**
 * After the approval of `saved` and before its apply: adopts the server the approved plan records,
 * by the id in the plan (never by a name), through the provider's connector, audited, never with a
 * reinstall; then checks that the provider reports the address the plan was made with, the one
 * recorded in `.opscrew/server.json` (`adopted.ipv4`, the plan's `TF_VAR_adopted_ipv4`). Nothing for
 * a plan that adopts no server.
 * @throws OpsCrewError `PROVIDER_ERROR` when the adoption fails, and `PHASE_PRECONDITION` when the
 * address differs; nothing is applied then.
 */
export async function adoptApproved(
  deps: Pick<PhaseDeps, "paths" | "env" | "fetch" | "redactor" | "version" | "reporter" | "audit">,
  input: {
    plan: DeployPlan;
    saved: Pick<SavedPlan, "planHash" | "changes" | "planJson">;
    /** The provider's adoption API (default: its connector's). */
    adoption?: Pick<ServerAdoptionApi, "adopt"> | undefined;
    /** The project's deploy key, which the provider keeps for the server. */
    deployPublicKey: string;
    phase: PhaseName;
    command: string;
  },
): Promise<void> {
  const planned = plannedAdoption(input.plan, input.saved, input.command);
  if (planned === undefined) return;
  const { provider } = planned.created;
  const { displayName, serverNoun, texts } = cloudProvider(provider);
  const app = input.plan.app.name;
  const expected = (await readAdoptedServer(deps.paths))?.ipv4;
  const audit = (action: string, detail: string) =>
    deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action,
      phase: input.phase,
      target: `${provider} server ${planned.id}`,
      detail: deps.redactor.redact(detail),
    });
  const adoption = input.adoption ?? vpsConnector(provider, deps).adoption;
  if (adoption === undefined) throw credentialsMissing(provider);
  deps.reporter.step(`Adopting the ${displayName} ${serverNoun} ${planned.id} for ${app}`);
  await audit(
    "adopt server",
    `for ${app}, as the approved plan ${input.saved.planHash} says; no reinstall`,
  );
  let adopted: AdoptionResult;
  try {
    adopted = await adoption.adopt({
      serverId: planned.id,
      app,
      deployKeyName: `opscrew-${app}`,
      deployPublicKey: input.deployPublicKey,
      reinstall: false,
    });
  } catch (error) {
    await audit("adopt failed", reasonOf(error));
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      deps.redactor.redact(
        `OpsCrew could not adopt the ${displayName} ${serverNoun} ${planned.id}: ${reasonOf(error)}. Nothing was applied.`,
      ),
      {
        hint: deps.redactor.redact(
          `${hintOf(error)}Check it in ${texts.runbook.console}, then run \`${input.command}\` again.`,
        ),
        cause: error,
      },
    );
  }
  await audit("adopted server", `tagged for ${app}`);
  if (expected === undefined || adopted.ipv4 !== expected) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${displayName} reports another address for ${serverNoun} ${planned.id} than the approved plan was made with, so OpsCrew applied nothing. The ${serverNoun} is tagged for ${app}; nothing on it changed.`,
      { hint: `Run \`${input.command}\` again: it reads the address again and plans with it.` },
    );
  }
  deps.reporter.success(
    `Adopted the ${displayName} ${serverNoun} ${planned.id} for ${app}; nothing on it changed.`,
  );
}
