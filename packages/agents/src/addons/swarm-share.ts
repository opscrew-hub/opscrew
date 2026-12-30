/**
 * What a run of one project does to an add-on's stack that the apps of a Docker Swarm share
 * (Feature 113, FR-11318), on the user's own Swarm and in their Portainer alike. The project that
 * turned the add-on on owns its settings, as the stack's own record says; another one changes only
 * its versions, or takes it over once the owner's app no longer uses it.
 */
import {
  keptSwarmAddonVariables,
  type RenderedSwarmAddonStack,
  type SwarmAddonRecord,
  swarmAddonChange,
  swarmAddonChangeNotes,
  swarmAddonLeftText,
  swarmAddonSecretName,
  swarmAddonUnusedText,
  swarmAddonVariableSources,
} from "@opscrew/iac-templates";

/** An add-on's stack that is there: what it says about itself, its file and its Swarm secrets. */
export interface LiveSwarmAddon extends SwarmAddonRecord {
  compose?: string | undefined;
  /** The names of the Swarm secrets its services use. */
  secrets: readonly string[];
}

/** The apps' stacks: this project's, and all with a running service that uses the add-on. */
export interface SwarmAddonApps {
  own: string;
  users: readonly string[];
}

/** A stack to deploy, with what of the one that is there stays. */
export interface SwarmAddonDeploy {
  compose: string;
  specSha256: string;
  configFiles: RenderedSwarmAddonStack["configFiles"];
  envKeys: string[];
  /** The variables that keep the value a running service has, and where it has it. */
  keptValues: { key: string; service: string; name: string }[];
  /** The variables that name a Swarm secret that is there and stays. */
  keptSecrets: Record<string, string>;
  /** The other apps' stacks that use the add-on. */
  usedBy: string[];
  notes: string[];
}

/** What the run does: nothing, for a reason when the stack differs from this project's, or a deploy. */
export type SwarmAddonStep =
  | { keep: { reason?: string }; deploy?: undefined }
  | { keep?: undefined; deploy: SwarmAddonDeploy };

/** `project`'s step for the add-on it `rendered`; `live` is absent when there is no stack yet. */
export function swarmAddonStep(
  rendered: RenderedSwarmAddonStack,
  live: LiveSwarmAddon | undefined,
  { own, users }: SwarmAddonApps,
): SwarmAddonStep {
  const change = live === undefined ? undefined : swarmAddonChange(rendered, live, { own, users });
  if (change?.kind === "same") return { keep: {} };
  if (change?.kind === "leave")
    return { keep: { reason: swarmAddonLeftText(rendered.kind, change) } };
  const kept = keptOf(
    rendered,
    live,
    change === undefined ? [] : keptSwarmAddonVariables(change, rendered, live?.compose),
  );
  // Never with this project's own instead: the data was made with the others.
  if (kept === undefined) {
    const owner = live?.owner ?? own;
    return {
      keep: { reason: swarmAddonLeftText(rendered.kind, { kind: "leave", owner, why: "values" }) },
    };
  }
  const { values, secrets } = kept;
  return {
    deploy: {
      ...(change?.kind === "versions"
        ? // Its own files are beside its stack file already.
          { compose: change.compose, specSha256: change.specSha256, configFiles: [] }
        : {
            compose: rendered.compose,
            specSha256: rendered.specSha256,
            configFiles: rendered.configFiles,
          }),
      envKeys: rendered.envKeys,
      keptValues: values,
      keptSecrets: secrets,
      usedBy: users.filter((user) => user !== own).sort(),
      notes:
        change === undefined
          ? []
          : swarmAddonChangeNotes(change, values.length + Object.keys(secrets).length > 0),
    },
  };
}

/** Where each of `variables` has its value now; `undefined` when one has none. */
function keptOf(
  { kind, secrets }: RenderedSwarmAddonStack,
  live: LiveSwarmAddon | undefined,
  variables: readonly string[],
): { values: SwarmAddonDeploy["keptValues"]; secrets: Record<string, string> } | undefined {
  const values: SwarmAddonDeploy["keptValues"] = [];
  const names: Record<string, string> = {};
  const sources = swarmAddonVariableSources(live?.compose ?? "");
  for (const variable of variables) {
    const secret = secrets.find((one) => one.variable === variable);
    if (secret === undefined) {
      const source = sources.get(variable);
      if (source === undefined) return undefined;
      values.push({ key: variable, ...source });
      continue;
    }
    const prefix = swarmAddonSecretName(kind, secret.key, "").slice(0, -12);
    const found = (live?.secrets ?? []).filter(
      (name) => name.startsWith(prefix) && /^[0-9a-f]{12}$/.test(name.slice(prefix.length)),
    );
    if (found.length !== 1) return undefined;
    names[variable] = found[0] as string;
  }
  return { values, secrets: names };
}

/**
 * Whether an add-on's stack is this project's to remove once no other app uses it: its app does, or
 * it owns the stack. Any other stays, also when nobody uses it: its own app may only not be deployed
 * yet.
 */
export function isItsSwarmAddon(
  live: Pick<SwarmAddonRecord, "owner">,
  { own, users }: SwarmAddonApps,
): boolean {
  return users.includes(own) || live.owner === own;
}

/**
 * What a teardown says of an add-on's `stack` that stays although no app uses it: another project
 * set it up, so whether it is still needed is that project's to say. `remove`: how the user removes it.
 */
export function swarmAddonOfOthersText(
  stack: string,
  { owner }: Pick<SwarmAddonRecord, "owner">,
  remove: string,
): string {
  return `The add-on stack ${stack}: no app on this Swarm uses it now, and ${owner === undefined ? "OpsCrew can't tell whose project" : `the project of ${owner}`} set it up, so OpsCrew left it. Once nobody needs it, ${remove}.`;
}

/** What a removal means for the project that set the stack up, when that is another one. */
export function swarmAddonRemovalNotes(
  live: Pick<SwarmAddonRecord, "owner">,
  own: string,
): string[] {
  return live.owner === undefined || live.owner === own ? [] : [swarmAddonUnusedText(live.owner)];
}

/** What an add-on's plan changes for the apps that share its stack, for its approval. */
export function swarmAddonSharing(plan: {
  notes?: readonly string[] | undefined;
  usedBy?: readonly string[] | undefined;
}): string[] {
  const { notes = [], usedBy = [] } = plan;
  return [...notes, ...(usedBy.length === 0 ? [] : [`Also used by: ${usedBy.join(", ")}`])];
}

/** Said when a Swarm secret that is no longer needed could not be removed. */
export function swarmSecretsLeftText(stack: string, names: readonly string[]): string {
  return `The Swarm still uses ${names.join(", ")}, which the add-on stack "${stack}" no longer needs, so OpsCrew left ${names.length === 1 ? "it" : "them"}. Once its services have been replaced, remove ${names.length === 1 ? "it" : "them"} on a manager with \`docker secret rm ${names.join(" ")}\`.`;
}
