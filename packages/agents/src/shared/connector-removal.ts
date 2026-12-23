/**
 * Servers the provider's Terraform cannot remove, removed through its connector (ADR 0029, D10).
 * The approved plan still lists each such server's deletion, so its hash, its approval and the
 * typed name cover it. After the approval, and after the shutdown the flow does first, OpsCrew
 * cancels each through the connector's `cancelServer`, takes it out of the state, plans again with
 * the approved plan's options, and applies that plan only when its changes are the approved plan's
 * without those deletions. Contabo's Terraform provider sends the cancel without the body Contabo
 * requires (research R8).
 */
import { rm } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type {
  IacApplyResult,
  IacEngine,
  PhaseName,
  PlanSummary,
  ResourceChange,
  ServerAdoptionApi,
  ServerSnapshotApi,
} from "@opscrew/contracts";
import { isRecord, listText, OpsCrewError, upperFirst } from "@opscrew/core";
import { type CloudProvider, isCloudProvider } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, cloudProvider } from "@opscrew/providers";
import { PORTAINER_ORIGIN_VALUE, SENSITIVE_VALUE } from "@opscrew/secops";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { vpsConnector } from "../providers";
import { maskSensitivePlanJson } from "../provision/plan-json";
import { planStop } from "./adapter-plan";
import { continued, hintOf, reasonOf } from "./errors";

/** What the apply of an approved plan needs of the run. */
export interface ConnectorRemovalRun {
  deps: Pick<PhaseDeps, "env" | "fetch" | "redactor" | "version" | "reporter" | "audit">;
  /** Phase recorded in the audit entries. */
  phase: PhaseName;
  /** The command that goes on after a stop, e.g. `opscrew destroy`. */
  command: string;
  engine: IacEngine;
  /** Absolute root module directory. */
  dir: string;
  /** Engine environment: provider tokens and `TF_ENCRYPTION`. Never logged. */
  env: Record<string, string | undefined>;
  /** The `-var`s the plan was made with, given to the apply again (OpenTofu checks them). */
  vars?: Record<string, string> | undefined;
  /** The server API the run was given for a provider (tests), else its connector's. */
  servers?: ((provider: CloudProvider) => ServerSnapshotApi | undefined) | undefined;
  /** The app whose servers these are: a server OpsCrew adopted is released from it. */
  app: string;
  /** The adoption API the run was given for a provider (tests), else its connector's. */
  adoption?: ((provider: CloudProvider) => ServerAdoptionApi | undefined) | undefined;
}

/** An approved plan: its file and hash, its changes, and its JSON, which holds the servers' ids. */
export type ApprovedPlan = Pick<PlanSummary, "planFile" | "planHash" | "changes"> & {
  planJson?: unknown;
};

/** A server the approved plan deletes (or replaces) that its provider's connector removes. */
interface ConnectorServer {
  change: ResourceChange;
  provider: CloudProvider;
  /** Its id as the plan's prior state records it; none when the plan JSON does not say. */
  id: string | undefined;
  /** `the Contabo server 202611001`, or with its address when the plan does not say its id. */
  label: string;
}

/** A server whose id the plan says. */
type KnownServer = ConnectorServer & { id: string };

/** What a stop after a cancel says to do: plan afresh, never apply the approved plan again. */
function afresh(command: string): string {
  return `Run \`${command}\` again without \`--approve\` to plan afresh`;
}

const PlanBeforeSchema = z.looseObject({
  resource_changes: z
    .array(
      z.looseObject({
        address: z.string(),
        change: z.looseObject({ before: z.unknown().optional() }),
      }),
    )
    .optional(),
});
const BeforeIdSchema = z.looseObject({
  id: z.union([z.string().trim().min(1), z.number().int().nonnegative().transform(String)]),
});
const BeforeAdoptedIdSchema = z.looseObject({
  input: z.looseObject({
    server_id: z.union([z.string().trim().min(1), z.number().int().positive().transform(String)]),
  }),
});

/** Matches a planned resource change against a provider's `serverResourceType` (`<type>` or `<type>.<name>`). */
function matchesServerChange(
  change: ResourceChange,
  before: unknown,
  provider: { id: string; terraform: { serverResourceType: string } },
): boolean {
  const spec = provider.terraform.serverResourceType;
  const [type, name] = spec.split(".");
  if (change.type !== type) return false;
  if (name === undefined) return true;
  if (change.address !== spec && !change.address.endsWith(`.${spec}`)) return false;
  if (isRecord(before) && isRecord(before.input) && typeof before.input.provider === "string") {
    return before.input.provider === provider.id;
  }
  return true;
}

/** The servers `approved` deletes or replaces whose provider has `connectorRemoval`, in plan order. */
function connectorServers(approved: ApprovedPlan): ConnectorServer[] {
  const removing = CLOUD_PROVIDERS.filter((provider) => provider.terraform.connectorRemoval);
  const json = PlanBeforeSchema.safeParse(approved.planJson);
  const changes = json.success ? (json.data.resource_changes ?? []) : [];
  return approved.changes.flatMap((change): ConnectorServer[] => {
    if (change.action !== "delete" && change.action !== "replace") return [];
    const before = changes.find((c) => c.address === change.address)?.change.before;
    const matched = removing.find((p) => matchesServerChange(change, before, p));
    if (matched === undefined || !isCloudProvider(matched.id)) return [];
    const provider = matched.id;
    const id = matched.terraform.connectorServerAdoption
      ? (() => {
          const adopted = BeforeAdoptedIdSchema.safeParse(before);
          return adopted.success ? adopted.data.input.server_id : undefined;
        })()
      : (() => {
          const direct = BeforeIdSchema.safeParse(before);
          return direct.success ? direct.data.id : undefined;
        })();
    const { displayName, serverNoun } = cloudProvider(provider);
    const label = `the ${displayName} ${serverNoun} ${id ?? change.address}`;
    return [{ change, provider, id, label }];
  });
}

/** True for a server the user ordered that OpsCrew adopted (ADR 0029, D14): it is released. */
const adoptedServer = (server: Pick<ConnectorServer, "provider">) =>
  cloudProvider(server.provider).terraform.connectorServerAdoption === true;

/**
 * Cancels `server` through its provider's connector, says and audits it with the day its contract
 * ends. A server the user ordered that OpsCrew adopted is released instead (its tag cleared, shut
 * down, never deleted or wiped), with what its provider says to do about its contract. `done` are
 * the servers cancelled (or released) before it.
 * @throws OpsCrewError `PROVIDER_ERROR` when it fails: the state is untouched.
 */
async function cancel(
  run: ConnectorRemovalRun,
  server: KnownServer,
  done: readonly ConnectorServer[],
): Promise<void> {
  const { deps } = run;
  const { displayName, serverNoun, credentials, texts } = cloudProvider(server.provider);
  const { console } = texts.destroy;
  const adopted = adoptedServer(server);
  const [verb, did] = adopted ? ["release", "released"] : ["cancel", "cancelled"];
  // As destroy's other calls on the server are audited.
  const target = `${server.provider} server ${server.id}`;
  const audit = (action: string, detail: string) =>
    deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action,
      phase: run.phase,
      target,
      detail: deps.redactor.redact(detail),
    });
  const missing = () =>
    new OpsCrewError(
      "CREDENTIALS_MISSING",
      `its credentials (${listText(credentials.envVars)}) are not set`,
      { hint: "Set them. " },
    );
  deps.reporter.step(
    adopted
      ? `Releasing ${server.label} through ${displayName}'s API (never deleted)`
      : `Cancelling ${server.label} through ${displayName}'s API`,
  );
  await audit(
    `${verb} server`,
    `${server.change.address}, which the approved plan ${adopted ? "removes; never deleted" : "deletes"}`,
  );
  let ends = "";
  let warnings: readonly string[] = [];
  try {
    if (adopted) {
      const api = run.adoption?.(server.provider) ?? vpsConnector(server.provider, deps).adoption;
      if (api === undefined) throw missing();
      ({ warnings } = await api.release(server.id, run.app));
    } else {
      const api = run.servers?.(server.provider) ?? vpsConnector(server.provider, deps).servers;
      if (api === undefined) throw missing();
      if (api.cancelServer === undefined) {
        throw new Error(`OpsCrew's ${displayName} connector cannot cancel a ${serverNoun}`);
      }
      ends = await api.cancelServer(server.id);
    }
  } catch (error) {
    const reason = reasonOf(error);
    await audit(`${verb} failed`, reason);
    const already = done.length > 0 ? ` ${cancelledText(done)} already.` : "";
    // A release that failed may not have shut the server down.
    const shutDown = adopted ? "" : ` ${shutDownText(console)}`;
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      deps.redactor.redact(
        `OpsCrew could not ${verb} ${server.label}: ${reason}. Nothing more was applied, and the infrastructure state is unchanged.${already}`,
      ),
      {
        hint: deps.redactor.redact(
          `${hintOf(error)}Check it in ${console}, then run \`${run.command}\` again; a ${serverNoun} ${did} already is not ${did} again.${shutDown}`,
        ),
        cause: error,
      },
    );
  }
  if (adopted) {
    await audit("released server", "its tag cleared and shut down; never deleted");
    deps.reporter.success(
      `Released ${server.label}: OpsCrew no longer manages it, and it is shut down, never deleted or wiped.`,
    );
    for (const warning of warnings) deps.reporter.warn(deps.redactor.redact(warning));
    return;
  }
  await audit("cancelled server", `contract ends ${ends}`);
  deps.reporter.success(`Cancelled ${server.label}: its contract ends on ${ends}.`);
}

/** What a stop says of a server it couldn't cancel: it is shut down, and where to start it again. */
function shutDownText(console: string): string {
  return `It is shut down: start it again in ${console} if you keep it.`;
}

/**
 * `The Contabo server 202611001 is cancelled` or `The Contabo server 1 and the Contabo server 2
 * are cancelled`; `released` when every one of them is a server OpsCrew adopted.
 */
function cancelledText(servers: readonly ConnectorServer[]): string {
  const text = listText(servers.map((server) => server.label));
  const did = servers.every(adoptedServer) ? "released" : "cancelled";
  return `${upperFirst(text)} ${servers.length === 1 ? "is" : "are"} ${did}`;
}

/** `create module.x` for a change, compared by its address and action. */
const changeKey = (change: Pick<ResourceChange, "action" | "address">) =>
  `${change.action} ${change.address}`;

/**
 * The differences between the plan made again and the approved one without the deletions of
 * `removed` (a replaced server's is then its create): what it has that it should not, then what
 * it lacks.
 */
function differences(
  approved: readonly ResourceChange[],
  again: readonly ResourceChange[],
  removed: ReadonlySet<string>,
): string[] {
  const expected = approved.flatMap((change) =>
    !removed.has(change.address)
      ? [changeKey(change)]
      : change.action === "replace"
        ? [changeKey({ ...change, action: "create" })]
        : [],
  );
  const got = again.map(changeKey);
  return [
    ...got
      .filter((key) => !expected.includes(key))
      .map((key) => `${key}: not in the approved plan`),
    ...expected
      .filter((key) => !got.includes(key))
      .map((key) => `${key}: in the approved plan, not in the plan made again`),
  ];
}

/**
 * The differences between what the two plans were made from: their configuration and each input
 * variable, compared with their sensitive values masked, as a saved plan (`approved`) keeps them;
 * `again` was just made with the environment `env`. A plan saved before Portainer's address had a
 * mask of its own holds the general one, which equals the new one and no other. No value is named.
 */
function inputDifferences(
  approved: unknown,
  again: unknown,
  env: Record<string, string | undefined>,
): string[] {
  const [before, after] = [
    maskSensitivePlanJson(approved),
    maskSensitivePlanJson(again, { portainerOrigin: env.TF_VAR_portainer_origin }),
  ].map((masked) => (isRecord(masked) ? masked : {}));
  const lines = isDeepStrictEqual(before?.configuration, after?.configuration)
    ? []
    : ["the infrastructure configuration: not the approved plan's"];
  const variables = (json: Record<string, unknown> | undefined): Record<string, unknown> =>
    isRecord(json?.variables) ? { ...json.variables } : {};
  const [was, now] = [variables(before), variables(after)];
  const origin = was.portainer_origin;
  if (isRecord(origin) && origin.value === SENSITIVE_VALUE) {
    was.portainer_origin = { ...origin, value: PORTAINER_ORIGIN_VALUE };
  }
  for (const name of [...new Set([...Object.keys(was), ...Object.keys(now)])].sort()) {
    if (!isDeepStrictEqual(was[name], now[name])) {
      lines.push(`variable ${name}: not the approved plan's value`);
    }
  }
  return lines;
}

/**
 * Applies the approved plan as `engine.apply` does (bound to its hash, with `allowDestroy`), after
 * its approval and the shutdown the flow does first. When it deletes or replaces a server whose
 * provider's Terraform cannot remove it (`terraform.connectorRemoval`), each such server is
 * cancelled through its provider's connector (its id from the plan's `before`), said and audited
 * with its end date, then taken out of the state; `replan` makes the plan again into the file it is
 * given, with the approved plan's options, and that plan is applied only when its changes are the
 * approved plan's without those deletions (address and action) and it was made from the same
 * configuration and variables (a plan saved by an earlier run may meet other files on disk). Its
 * file is removed afterwards. Without `replan`, or for any other plan, the engine calls are
 * exactly `engine.apply`'s.
 * @throws OpsCrewError `PHASE_PRECONDITION` before anything is cancelled when the plan does not say
 * a server's id; `PROVIDER_ERROR` when a cancel fails (the state is untouched);
 * `PHASE_PRECONDITION` naming the differences, audited, when the plan made again differs (nothing
 * more is applied); and the engine's error, continued, when the state removal or the plan fails.
 */
export async function applyWithConnectorRemoval(
  run: ConnectorRemovalRun,
  approved: ApprovedPlan,
  options: {
    allowDestroy: boolean;
    replan?: ((planFile: string) => Promise<PlanSummary>) | undefined;
  },
): Promise<IacApplyResult> {
  const { deps, engine, dir, env, command } = run;
  const apply = (plan: Pick<PlanSummary, "planFile" | "planHash">) =>
    engine.apply(
      dir,
      plan.planFile,
      { approvedPlanHash: plan.planHash, allowDestroy: options.allowDestroy },
      { env, ...(run.vars !== undefined ? { vars: run.vars } : {}) },
    );
  const servers = options.replan === undefined ? [] : connectorServers(approved);
  if (options.replan === undefined || servers.length === 0) return apply(approved);

  // Every id first: no server is cancelled when one of them cannot be.
  const unknown = servers.find((server) => server.id === undefined);
  if (unknown !== undefined) {
    const adopted = adoptedServer(unknown);
    const [verb, did] = adopted ? ["release", "released"] : ["cancel", "cancelled"];
    // Nothing released a server the user ordered, so it isn't said to be shut down.
    const shutDown = adopted
      ? ""
      : ` ${shutDownText(cloudProvider(unknown.provider).texts.destroy.console)}`;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The approved plan deletes ${unknown.label} without saying its id, so OpsCrew cannot ${verb} it. Nothing was ${did}, and the infrastructure state is unchanged.`,
      { hint: `${afresh(command)}.${shutDown}` },
    );
  }
  const known = servers.filter((server): server is KnownServer => server.id !== undefined);
  for (const [index, server] of known.entries()) {
    await cancel(run, server, known.slice(0, index));
  }
  const addresses = servers.map((server) => server.change.address);
  const file = `${approved.planFile.replace(/\.tfplan$/, "")}-rest.tfplan`;
  const labels = listText(servers.map((server) => server.label));
  const did = servers.every(adoptedServer) ? "released" : "cancelled";
  let again: PlanSummary;
  try {
    await engine.stateRemove(dir, addresses, { env });
    await deps.audit.append({
      kind: "iac",
      actor: "opscrew",
      action: "state rm",
      phase: run.phase,
      target: approved.planHash,
      detail: `${addresses.join(", ")}, ${did} through its provider's connector`,
    });
    deps.reporter.step(`Planning the rest again without ${labels}`);
    again = await options.replan(file);
  } catch (error) {
    await rm(file, { force: true });
    throw continued(error, {
      said: `${cancelledText(servers)} already.`,
      next: `${afresh(command)}: a server ${did} already is not ${did} again.`,
    });
  }
  try {
    const removed = new Set(addresses);
    const found = [
      ...differences(approved.changes, again.changes, removed),
      ...inputDifferences(approved.planJson, again.planJson, env),
    ];
    if (found.length > 0) {
      await deps.audit.append({
        kind: "iac",
        actor: "opscrew",
        action: "plan again",
        phase: run.phase,
        target: again.planHash,
        decision: "refused",
        detail: `the plan made again is not the approved plan ${approved.planHash} without the deletion of ${addresses.join(", ")}: ${found.join("; ")}`,
      });
      const one = servers.length === 1;
      throw planStop(
        `The plan made again without the ${did} ${labels.replace(/^the /, "")} is not the approved plan without ${one ? "its" : "their"} deletion, so OpsCrew stopped and applied nothing more:`,
        found,
        `The ${one ? "server stays" : "servers stay"} ${did} and ${one ? "is" : "are"} out of the infrastructure state, so the approved plan cannot be applied any more. Run \`opscrew drift\` to see what changed, then run \`${command}\` again without \`--approve\`: it plans what is left.`,
      );
    }
    await deps.audit.append({
      kind: "iac",
      actor: "opscrew",
      action: "plan again",
      phase: run.phase,
      target: again.planHash,
      detail: `the approved plan ${approved.planHash} without the deletion of ${addresses.join(", ")}`,
    });
    return await apply(again);
  } finally {
    await rm(again.planFile, { force: true });
  }
}
