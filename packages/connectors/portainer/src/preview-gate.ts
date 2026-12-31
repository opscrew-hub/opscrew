/**
 * The preview gate's stack in the user's Portainer (feature 113, plan.md D7, ADR 0026's amendment
 * of 2026-12-30): its read-only inspection, the plan approved by hash, the apply and the removal.
 *
 * The stack is static: created from text, never from Git, and without a webhook. The plan binds the
 * stack file, each Swarm config, the values (by their keyed fingerprints), the Swarm it was made
 * for and every other stack that was there. Whoever breaks into the gate controls that whole Swarm,
 * so each plan that changes anything needs `allowDestroy` and the typed `<app>-<env>`.
 */
import { listText, OpsCrewError, sha256Hex, zodIssues } from "@opscrew/core";
import { z } from "zod";
import {
  type ApplyStackOptions,
  deployBaseline,
  deployWait,
  list,
  NEW_DEPLOY,
  str,
  waitForDeploy,
} from "./apply";
import {
  answerLost,
  PortainerApiError,
  type PortainerClient,
  type StackDetails,
  type SwarmConfigSummary,
  type VolumeSummary,
} from "./client";
import {
  AppNameSchema,
  PREVIEW_GATE_MARKER,
  PREVIEW_LABEL,
  previewGateNames,
  SwarmConfigNameSchema,
} from "./names";
import {
  ComposeTextSchema,
  composeVariables,
  STACK_PLAN_SCHEMA_VERSION,
  type StackChange,
  type StackPlan,
  StackPlanSchema,
  stackPlanHash,
  valuesDigestOf,
} from "./plan";
import { valueFingerprints } from "./values";

/** A stack on the Swarm beside the gate and its previews. */
export interface OtherStack {
  /** Its name; a service or Compose project outside any stack has its own. */
  name: string;
  /** The images it runs, sorted, as far as Docker says. */
  images: string[];
}

/** What {@link inspectPreviewGate} found (read-only). */
export interface PreviewGateFacts {
  /** The Swarm the environment is a manager of. */
  swarmId: string;
  /** The stack of the gate's name in Portainer. */
  stack?: StackDetails;
  /** Its stack file; absent when Portainer doesn't give it. */
  compose?: string;
  /** Services run under the gate's name that no stack of Portainer's accounts for. */
  unmanaged: boolean;
  /** Everything else that runs on the Swarm, or that Portainer keeps for it, by name. */
  others: OtherStack[];
  /** Containers on the manager outside any stack or Compose project, by image (a count each). */
  containers: Record<string, number>;
  /** The stacks of this app's previews. */
  previews: string[];
  /** The volumes of this app's previews, those whose stack is gone too. */
  previewVolumes: string[];
  /** The Swarm configs of the gate's names. */
  configs: SwarmConfigSummary[];
  /** The volumes of the gate's stack, each with the node it is on. */
  volumes: Pick<VolumeSummary, "name" | "nodeName">[];
}

/** Reads what a gate of `app` has or would meet on the environment's Swarm. */
export async function inspectPreviewGate(
  client: PortainerClient,
  environmentId: number,
  app: string,
): Promise<PreviewGateFacts> {
  const names = previewGateNames(app);
  const swarmId = (await client.swarmInfo(environmentId)).id;
  const stacks = await client.listStacks(environmentId);
  const services = await client.listSwarmServices(environmentId);
  const containers = await client.listContainers(environmentId);
  const configs = await client.listSwarmConfigs(environmentId);
  const volumes = await client.listVolumes(environmentId);

  const stack = stacks.find(({ name }) => name.toLowerCase() === names.stack);
  const compose =
    stack === undefined ? undefined : await client.getStackFile(stack.id).catch(() => undefined);

  const others = new Map<string, Set<string>>();
  const foreign = new Set<string>();
  const previews = new Set<string>();
  const add = (name: string, image?: string) => {
    if (name.toLowerCase() === names.stack) return;
    const images = others.get(name) ?? new Set<string>();
    if (image !== undefined) images.add(image);
    others.set(name, images);
  };
  for (const service of services) {
    const name = service.stack ?? service.name;
    // A preview's name alone doesn't make a stack a preview: each service carries the app's label.
    if (isPreviewStack(names.previews, name)) {
      if (service.previewOf === app) previews.add(name);
      else foreign.add(name);
    }
    add(name, service.image);
  }
  for (const { name } of stacks) add(name);
  const loose = new Map<string, number>();
  for (const container of containers) {
    if (container.swarm !== undefined) continue;
    if (container.project !== undefined) add(container.project, container.image);
    else {
      const image = container.image ?? "an image Docker doesn't name";
      loose.set(image, (loose.get(image) ?? 0) + 1);
    }
  }
  for (const name of foreign) previews.delete(name);
  for (const name of previews) others.delete(name);

  return {
    swarmId,
    ...(stack === undefined ? {} : { stack }),
    ...(compose === undefined ? {} : { compose }),
    unmanaged: stack === undefined && services.some((service) => service.stack === names.stack),
    others: [...others]
      .map(([name, images]) => ({ name, images: [...images].sort() }))
      .sort((a, b) => (a.name < b.name ? -1 : 1)),
    containers: Object.fromEntries([...loose].sort(([a], [b]) => (a < b ? -1 : 1))),
    previews: [...previews].sort(),
    previewVolumes: volumes
      .filter(
        ({ project, previewOf }) =>
          previewOf === app && project !== undefined && isPreviewStack(names.previews, project),
      )
      .map(({ name }) => name)
      .sort(),
    configs: configs.filter(({ name }) => name.startsWith(names.configs)),
    volumes: volumes
      .filter(({ project }) => project === names.stack)
      .map(({ name, nodeName }) => ({ name, ...(nodeName === undefined ? {} : { nodeName }) }))
      .sort((a, b) => (a.name < b.name ? -1 : 1)),
  };
}

/** `opscrew-<app>-pr-<n>`: 1 to 6 digits, none leading zero, as the gate names a preview. */
function isPreviewStack(prefix: string, name: string): boolean {
  return name.startsWith(prefix) && /^[1-9][0-9]{0,5}$/.test(name.slice(prefix.length));
}

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, { message: "must be a SHA-256 (hex)" });

const DesiredPreviewGateSchema = z.strictObject({
  /** The environment's app name, `<app>-<env>`: what the approval has typed. */
  app: AppNameSchema,
  environmentId: z.int().positive(),
  /** The gate's stack file (iac-templates' `renderPreviewGate`). */
  compose: ComposeTextSchema,
  /** The Swarm configs the file names, each named after its content. */
  configs: z
    .array(z.strictObject({ name: SwarmConfigNameSchema, sha256: Sha256 }))
    .min(1)
    .max(16),
  /** `valueFingerprints()` of the stack's variables, exactly those the file names. */
  fingerprints: z.record(z.string(), Sha256),
  /** The other stacks the caller found and allowed there (ADR 0026, term 6). */
  others: z.array(z.string().min(1)),
});
export type DesiredPreviewGate = z.input<typeof DesiredPreviewGateSchema>;

/**
 * How the gate in Portainer differs from the one the plan makes, each a sentence that names no
 * value; none: it is as approved. Nothing of it there is one difference.
 */
export function previewGateDifferences(
  facts: PreviewGateFacts,
  desired: Pick<DesiredPreviewGate, "compose" | "configs" | "fingerprints">,
): string[] {
  const { stack, compose } = facts;
  if (stack === undefined) return ["The preview gate is not in your Portainer."];
  const present = new Set(facts.configs.map(({ name }) => name));
  const missing = desired.configs.filter(({ name }) => !present.has(name)).map(({ name }) => name);
  const values = Object.keys(desired.fingerprints)
    .filter((key) => stack.envFingerprints?.[key] !== desired.fingerprints[key])
    .sort();
  return [
    ...(compose !== undefined && sha256Hex(compose) === sha256Hex(desired.compose)
      ? []
      : ["The preview gate's stack file is not the one the plan makes."]),
    ...(stack.status === undefined || stack.status === 1
      ? []
      : ["The preview gate is stopped in Portainer."]),
    ...(values.length === 0
      ? []
      : [
          `The preview gate's ${listText(values)} in Portainer ${values.length === 1 ? "differs" : "differ"} from what OpsCrew sends now.`,
        ]),
    ...(missing.length === 0 ? [] : [`The Swarm lacks the gate's config ${listText(missing)}.`]),
  ];
}

/** The plan that creates or updates the gate, or says it is in place or what stands in its way. */
export function planPreviewGate(facts: PreviewGateFacts, desired: DesiredPreviewGate): StackPlan {
  const parsed = DesiredPreviewGateSchema.safeParse(desired);
  if (!parsed.success) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `OpsCrew can't plan the preview gate from this: ${zodIssues(parsed.error)}`,
    );
  }
  const d = parsed.data;
  const names = previewGateNames(d.app);
  checkGateFile(d.compose);
  const envKeys = composeVariables(d.compose);
  if (envKeys.join() !== Object.keys(d.fingerprints).sort().join()) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The preview gate's stack file and its values don't name the same variables.",
    );
  }
  for (const { name, sha256 } of d.configs) {
    if (!name.startsWith(names.configs) || !name.endsWith(`-${sha256.slice(0, 12)}`)) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `The Swarm config ${name} is not one of the preview gate's, named after its content.`,
      );
    }
  }
  const plan = (change: Omit<StackChange, "id">, sends = false): StackPlan => ({
    schemaVersion: STACK_PLAN_SCHEMA_VERSION,
    purpose: "preview-gate",
    app: d.app,
    environmentId: d.environmentId,
    swarmId: facts.swarmId,
    changes: [{ id: "preview-gate-stack", ...change }],
    findings: [],
    record: { stacks: [], volumes: [] },
    ...(sends ? { valuesDigest: gateValuesDigest(names.stack, d.fingerprints) } : {}),
  });
  const { stack } = facts;
  const blocked = blockedBy(facts, d.app);
  if (blocked !== undefined) {
    return plan({
      title: `Create the preview gate ${names.stack}`,
      state: "blocked",
      reason: blocked,
      params: { action: "install", name: names.stack },
    });
  }
  const wanted = new Map(d.configs.map(({ name, sha256 }) => [name, sha256]));
  for (const { name, sha256, app } of facts.configs) {
    if (wanted.has(name) && (sha256 !== wanted.get(name) || app !== d.app)) {
      return plan({
        title: `Create the preview gate ${names.stack}`,
        state: "blocked",
        reason: `The Swarm has a config named ${name} that OpsCrew didn't create, or that was changed. Remove it (\`docker config rm ${name}\` on the manager), then run the command again.`,
        params: { action: "install", name: names.stack },
      });
    }
  }
  const same = previewGateDifferences(facts, d).length === 0;
  const params = {
    name: names.stack,
    ...(stack === undefined ? {} : { stackId: stack.id }),
    composeSha256: sha256Hex(d.compose),
    configHashes: d.configs.map(({ name, sha256 }) => `${name}=${sha256}`).sort(),
    envKeys,
    otherStacks: [...new Set(d.others)].sort(),
    confirmPhrase: d.app,
    requiresAllowDestroy: true,
  };
  if (same) {
    return plan({
      title: `The preview gate ${names.stack} is up to date`,
      state: "in-place",
      params: { action: "noop", ...params },
    });
  }
  return plan(
    {
      title: `${stack === undefined ? "Create" : "Update"} the preview gate ${names.stack}, a static stack with full access to the Swarm's Docker`,
      state: "change",
      params: {
        action: stack === undefined ? "create" : "update",
        ...params,
        staleConfigs: facts.configs
          .filter(({ name, app }) => app === d.app && !wanted.has(name))
          .map(({ name }) => name)
          .sort(),
      },
    },
    true,
  );
}

/** The plan that removes `app`'s gate with its previews, volumes and configs. */
export function planPreviewGateRemoval(
  facts: PreviewGateFacts,
  target: { app: string; environmentId: number },
): StackPlan {
  const names = previewGateNames(target.app);
  const configs = facts.configs
    .filter(({ app }) => app === target.app)
    .map(({ name }) => name)
    .sort();
  const { stack, previews, previewVolumes, volumes } = facts;
  const plan = (change: Omit<StackChange, "id">): StackPlan => ({
    schemaVersion: STACK_PLAN_SCHEMA_VERSION,
    purpose: "preview-gate",
    app: target.app,
    environmentId: target.environmentId,
    swarmId: facts.swarmId,
    changes: [{ id: "preview-gate-stack", ...change }],
    findings: [],
    record: { stacks: [], volumes: [] },
  });
  const title = `Remove the preview gate ${names.stack} and every preview with its data`;
  const blocked =
    blockedBy(facts, target.app) ??
    (stack !== undefined
      ? undefined
      : previews.length > 0
        ? `The previews ${listText(previews)} run, and the gate that removes them is gone from Portainer. Run \`opscrew provision\` for this environment, which puts the gate back, then run the command again. If it refuses because of what else runs on the Swarm now, remove the previews by hand on its manager, then run the command again: ${byHand(facts, target.app)}.`
        : previewVolumes.length > 0
          ? `The gate is gone from Portainer, and data of previews is left in ${listText(previewVolumes)}. Remove it by hand on the Swarm's manager, then run the command again: ${byHand(facts, target.app)}.`
          : undefined);
  if (blocked !== undefined) {
    return plan({
      title,
      state: "blocked",
      reason: blocked,
      params: { action: "remove", name: names.stack },
    });
  }
  if (stack === undefined && volumes.length === 0 && configs.length === 0) {
    return plan({
      title: `The preview gate ${names.stack} is already gone`,
      state: "in-place",
      params: { action: "noop", name: names.stack },
    });
  }
  return plan({
    title,
    state: "change",
    params: {
      action: "remove",
      name: names.stack,
      ...(stack === undefined ? {} : { stackId: stack.id }),
      previews,
      volumes: volumes.map(({ name }) => name),
      configs,
      confirmPhrase: target.app,
      requiresAllowDestroy: true,
    },
  });
}

/** How to remove what is left of `app`'s previews on the Swarm's manager. */
function byHand(facts: Pick<PreviewGateFacts, "previews">, app: string): string {
  const { previews } = facts;
  const volumes = `\`docker volume rm $(docker volume ls --quiet --filter label=${PREVIEW_LABEL}=${app})\``;
  return previews.length === 0
    ? volumes
    : `\`docker stack rm ${previews.join(" ")}\`, and once their containers are gone, ${volumes}`;
}

/** Why OpsCrew may not touch what has the gate's name; `undefined` when it may. */
function blockedBy(facts: PreviewGateFacts, app: string): string | undefined {
  const name = previewGateNames(app).stack;
  const { stack, compose } = facts;
  if (facts.unmanaged) {
    return `The Swarm runs a stack named ${name} that Portainer didn't create, so OpsCrew leaves it alone. Remove or rename it, then run the command again.`;
  }
  if (stack === undefined) return undefined;
  if (stack.gitConfig !== undefined || stack.autoUpdate !== undefined) {
    return `Portainer's stack ${name} comes from Git or has a webhook. The preview gate is a stack only OpsCrew changes, so OpsCrew leaves this one alone. Remove or rename it, then run the command again.`;
  }
  if (compose === undefined) {
    return `Portainer has a stack named ${name} and didn't give its file, so OpsCrew can't tell whether it made it. Use an administrator's token, then run the command again.`;
  }
  if (!isGateFile(compose)) {
    return `Portainer has a stack named ${name} that OpsCrew didn't create. Remove or rename it, then run the command again.`;
  }
  return undefined;
}

function isGateFile(compose: string): boolean {
  return compose.split("\n", 1)[0]?.trim() === PREVIEW_GATE_MARKER;
}

/** What the gate's file must be whatever rendered it: OpsCrew's, with no port and no Portainer key. */
function checkGateFile(compose: string): void {
  if (
    !isGateFile(compose) ||
    compose.includes("PORTAINER_API_KEY") ||
    /^\s+(?:ports|privileged):/m.test(compose) ||
    !compose.includes("node.role == manager")
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "This is not the stack file of a preview gate: it must be OpsCrew's own, run on the manager only, publish no port and hold no Portainer key.",
    );
  }
}

function gateValuesDigest(stack: string, fingerprints: Readonly<Record<string, string>>): string {
  return valuesDigestOf({ next: { [stack]: { ...fingerprints } } });
}

/** What an approval has to say for a gate's plan to be applied. */
export interface PreviewGateApproval {
  /** The hash the user approved (`stack-apply`). */
  approvedHash: string;
  /** What the user typed: `<app>-<env>`. */
  confirmPhrase: string | undefined;
  allowDestroy: boolean;
}

/** Options for {@link applyPreviewGate}. */
export interface ApplyPreviewGateOptions extends PreviewGateApproval {
  compose: string;
  /** The configs' contents, by name. */
  configs: Readonly<Record<string, string>>;
  /** The values of the stack's variables (secrets). */
  env: Readonly<Record<string, string>>;
  /** The local value key the plan's fingerprints were made with. */
  valueKey: Uint8Array;
  wait?: ApplyStackOptions["wait"];
  /** The command to run again after a failure. */
  again?: string;
}

/**
 * The one change of an approved gate plan, once the approval is complete: the plan's own hash,
 * `allowDestroy` and the typed name. `undefined` when there is nothing to do.
 */
function approvedChange(plan: StackPlan, approval: PreviewGateApproval): StackChange | undefined {
  const parsed = StackPlanSchema.safeParse(plan);
  const change = parsed.data?.changes[0];
  if (!parsed.success || parsed.data.purpose !== "preview-gate" || change === undefined) {
    throw new OpsCrewError("INVALID_INPUT", "This is not a plan for a preview gate.");
  }
  if (approval.approvedHash !== stackPlanHash(parsed.data)) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "This preview gate plan is not the one that was approved, so OpsCrew changes nothing in Portainer.",
      { hint: "Look at the current plan and approve it by its hash." },
    );
  }
  if (change.state === "in-place") return undefined;
  if (change.state === "blocked") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      change.reason ?? "Something stands in the preview gate's way.",
    );
  }
  if (approval.allowDestroy !== true) {
    throw new OpsCrewError(
      "DESTROY_NOT_APPROVED",
      "A preview gate has full access to the Swarm and deletes previews with their data, so its plan needs an approval that allows destroying. Nothing in Portainer was changed.",
    );
  }
  const phrase = str(change.params, "confirmPhrase");
  if (approval.confirmPhrase !== phrase) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The preview gate's plan needs "${phrase}" typed. Nothing in Portainer was changed.`,
    );
  }
  return change;
}

/**
 * Creates or updates the gate of an approved plan. Before it changes anything it checks the
 * approval, the file, each config and the values against the plan, then reads the Swarm again: a
 * stack that came since the plan was made refuses it.
 */
export async function applyPreviewGate(
  client: PortainerClient,
  plan: StackPlan,
  options: ApplyPreviewGateOptions,
): Promise<{ applied: boolean; stackId?: number }> {
  for (const [name, value] of Object.entries(options.env)) {
    if (value !== "") client.registerSecret(value, name);
  }
  const change = approvedChange(plan, options);
  if (change === undefined) return { applied: false };
  const { params } = change;
  const action = str(params, "action");
  if (action !== "create" && action !== "update") {
    throw new OpsCrewError("INVALID_INPUT", "This plan removes the preview gate.");
  }
  const again = options.again ?? "opscrew provision";
  const name = str(params, "name");
  const mismatch = (what: string) =>
    new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `${what} not the one the approved plan names. Nothing in Portainer was changed.`,
      { hint: `Run \`${again}\` again for a fresh plan.` },
    );
  if (sha256Hex(options.compose) !== str(params, "composeSha256")) {
    throw mismatch("The preview gate's stack file is");
  }
  checkGateFile(options.compose);
  const configs = list(params, "configHashes").map((pair) => {
    const at = pair.indexOf("=");
    return { name: pair.slice(0, at), sha256: pair.slice(at + 1) };
  });
  for (const config of configs) {
    const content = options.configs[config.name];
    if (content === undefined || sha256Hex(content) !== config.sha256) {
      throw mismatch(`The Swarm config ${config.name} is`);
    }
  }
  const envKeys = list(params, "envKeys");
  // An empty value is no value: Docker would take one of its own environment's for it.
  const missing = envKeys.filter((key) => !options.env[key]);
  if (missing.length > 0 || Object.keys(options.env).some((key) => !envKeys.includes(key))) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The preview gate needs a value for ${listText(envKeys)}, and no other. Nothing in Portainer was changed.`,
    );
  }
  const fingerprints = valueFingerprints(options.valueKey, options.env);
  if (gateValuesDigest(name, fingerprints) !== plan.valuesDigest) {
    throw mismatch("A value of the preview gate's is");
  }

  const facts = await inspectPreviewGate(client, plan.environmentId, plan.app);
  if (facts.swarmId !== plan.swarmId) {
    throw mismatch("The Docker Swarm behind this Portainer environment is");
  }
  const planned = new Set(list(params, "otherStacks"));
  const added = facts.others.map((other) => other.name).filter((other) => !planned.has(other));
  if (added.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Since the plan was made, ${listText(added.map((other) => `"${other}"`))} came to this Docker Swarm. The preview gate would have full access to it, so nothing in Portainer was changed.`,
      { hint: `Run \`${again}\` again: OpsCrew checks what runs there and makes a fresh plan.` },
    );
  }
  const blocked = blockedBy(facts, plan.app);
  if (blocked !== undefined) throw new OpsCrewError("PHASE_PRECONDITION", blocked);
  if (facts.stack?.id !== params.stackId) {
    throw mismatch(`Portainer's stack ${name} is`);
  }

  const there = new Map(facts.configs.map((config) => [config.name, config]));
  for (const config of configs) {
    const found = there.get(config.name);
    if (found === undefined) {
      await client.createSwarmConfig(plan.environmentId, {
        name: config.name,
        content: options.configs[config.name] ?? "",
        app: plan.app,
      });
    } else if (found.sha256 !== config.sha256 || found.app !== plan.app) {
      throw mismatch(`The Swarm config ${config.name} is`);
    }
  }
  const wait = deployWait(options.wait);
  const env = envKeys.map((key) => ({ name: key, value: options.env[key] ?? "" }));
  let stackId: number;
  if (facts.stack === undefined) {
    const created = await client.createSwarmStringStack(plan.environmentId, facts.swarmId, {
      name,
      compose: options.compose,
      env,
    });
    stackId = created.id;
    await waitForDeploy({ client, wait, again }, created, NEW_DEPLOY, name);
  } else {
    stackId = facts.stack.id;
    const baseline = await deployBaseline(client, stackId);
    const updated = await client.updateStringStack(stackId, plan.environmentId, {
      compose: options.compose,
      env,
      prune: true,
    });
    await waitForDeploy({ client, wait, again }, updated, baseline, name);
  }
  // One a service still uses stays until the next change or the removal.
  for (const config of params.staleConfigs === undefined ? [] : list(params, "staleConfigs")) {
    await client.removeSwarmConfig(plan.environmentId, config);
  }
  return { applied: true, stackId };
}

/** Options for {@link removePreviewGate}. */
export interface RemovePreviewGateOptions extends PreviewGateApproval {
  /**
   * The program in the gate's container that takes no more requests and removes every preview
   * (iac-templates' `PREVIEW_GATE_RUNNER_PATH` and `PREVIEW_GATE_CLOSE`).
   */
  close: readonly string[];
  wait?: ApplyStackOptions["wait"];
  again?: string;
}

/** The gate's program ends with this while a preview is left; it is asked again. */
const STILL_CLOSING = 75;
/** One run of it: a minute of previews, the last one, and reading them. */
const CLOSE_TIMEOUT_MS = 4 * 60_000;

/**
 * Removes the gate of an approved plan: first it stops taking requests and removes each preview
 * with its data, then its stack, volumes and configs go. Nothing without OpsCrew's label is
 * touched: `kept` names stacks that only look like a preview.
 */
export async function removePreviewGate(
  client: PortainerClient,
  plan: StackPlan,
  options: RemovePreviewGateOptions,
): Promise<{ removed: boolean; kept: string[] }> {
  const change = approvedChange(plan, options);
  if (change === undefined) return { removed: false, kept: [] };
  if (str(change.params, "action") !== "remove") {
    throw new OpsCrewError("INVALID_INPUT", "This plan doesn't remove the preview gate.");
  }
  const again = options.again ?? "opscrew destroy";
  const { environmentId, app } = plan;
  const names = previewGateNames(app);
  const wait = deployWait(options.wait);
  const facts = await inspectPreviewGate(client, environmentId, app);
  if (facts.swarmId !== plan.swarmId || facts.stack?.id !== change.params.stackId) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "The preview gate in Portainer is not the one the approved plan names. Nothing was removed.",
      { hint: `Run \`${again}\` again for a fresh plan.` },
    );
  }
  const blocked = blockedBy(facts, app);
  if (blocked !== undefined) throw new OpsCrewError("PHASE_PRECONDITION", blocked);

  if (facts.stack !== undefined) {
    await closeGate(client, facts, { environmentId, app, close: options.close, wait, again });
    // The gate says what it removed; the Swarm itself says that nothing is left.
    const left = await inspectPreviewGate(client, environmentId, app);
    if (left.previews.length > 0 || left.previewVolumes.length > 0) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `The preview gate takes no more requests, but ${listText([...left.previews, ...left.previewVolumes])} ${left.previews.length + left.previewVolumes.length === 1 ? "is" : "are"} still on the Swarm. The gate and its stack are still there.`,
        {
          hint: `Run \`${again}\` again in a few minutes. If the same is left then, remove it by hand on the Swarm's manager first: ${byHand(left, app)}.`,
        },
      );
    }
    await client.removeStack(facts.stack.id, environmentId);
  }
  // Docker gives volumes and configs free only once the stack's last task is gone.
  const until = wait.now() + wait.timeoutMs;
  const volumes = new Set(facts.volumes);
  const configs = new Set(facts.configs.filter((one) => one.app === app).map(({ name }) => name));
  for (;;) {
    for (const volume of volumes) {
      const gone = await client
        .removeVolume(environmentId, volume.name, volume.nodeName)
        .catch((error: unknown) => {
          if (inUse(error)) return undefined;
          throw error;
        });
      if (gone !== undefined) volumes.delete(volume);
    }
    for (const config of configs) {
      if ((await client.removeSwarmConfig(environmentId, config)) !== "in-use") {
        configs.delete(config);
      }
    }
    if (volumes.size === 0 && configs.size === 0) break;
    if (wait.now() >= until) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `The preview gate ${names.stack} is removed, but Docker still uses ${listText([...[...volumes].map(({ name }) => name), ...configs])}.`,
        { hint: `Run \`${again}\` again in a few minutes.` },
      );
    }
    await wait.sleep(wait.intervalMs);
  }
  const after = await inspectPreviewGate(client, environmentId, app);
  return {
    removed: true,
    kept: after.others
      .map(({ name }) => name)
      .filter((name) => isPreviewStack(names.previews, name)),
  };
}

function inUse(error: unknown): boolean {
  return (
    error instanceof PortainerApiError &&
    (error.status === 409 || /\bin use\b/i.test(error.message))
  );
}

/** Has the gate take no more requests and remove every preview, however often that takes. */
async function closeGate(
  client: PortainerClient,
  facts: PreviewGateFacts,
  input: {
    environmentId: number;
    app: string;
    close: readonly string[];
    wait: ReturnType<typeof deployWait>;
    again: string;
  },
): Promise<void> {
  const { environmentId, app, wait, again } = input;
  const until = wait.now() + wait.timeoutMs;
  const names = previewGateNames(app);
  for (;;) {
    let said = "";
    try {
      const ran = await runInPreviewGate(client, environmentId, app, {
        command: input.close,
        timeoutMs: CLOSE_TIMEOUT_MS,
      });
      if (ran?.exitCode === 0) return;
      // A gate that doesn't run takes no request, and has nothing to remove when no preview runs.
      if (ran === undefined && facts.previews.length === 0) return;
      said = ran?.output.trim().split("\n").at(-1) ?? "its runner isn't running";
      if (ran !== undefined && ran.exitCode !== STILL_CLOSING) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `The preview gate could not remove its previews (exit code ${ran.exitCode}). Nothing else was removed.`,
          { hint: `Look at the log of ${names.runner} in Portainer, then run \`${again}\` again.` },
        );
      }
    } catch (error) {
      // A proxy gave up on a long answer; the gate goes on with it.
      if (!answerLost(error)) throw error;
      said = "no answer yet";
    }
    if (wait.now() >= until) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `The preview gate has not removed all its previews yet (${said}). The gate and its stack are still there.`,
        {
          hint: `Look at the stack ${names.stack} in Portainer, start it if it is stopped, then run \`${again}\` again.`,
        },
      );
    }
    await wait.sleep(wait.intervalMs);
  }
}

/**
 * Runs `command` in the gate's half that has access to Docker, for the user on this computer
 * (`opscrew preview`); `undefined` when no container of it runs.
 */
export async function runInPreviewGate(
  client: PortainerClient,
  environmentId: number,
  app: string,
  input: { command: readonly string[]; timeoutMs?: number },
): Promise<{ exitCode: number; output: string } | undefined> {
  const { stack, runner } = previewGateNames(app);
  const container = (await client.listContainers(environmentId)).find(
    ({ running, swarm }) => running && swarm?.stack === stack && swarm.service === runner,
  );
  if (container === undefined) return undefined;
  return client.containerExecOutput(environmentId, container.id, {
    ...input,
    node: container.nodeName,
  });
}
