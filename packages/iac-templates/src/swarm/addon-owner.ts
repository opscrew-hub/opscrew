/**
 * Whose settings an add-on's stack on a Docker Swarm has (Feature 113, FR-11318). Apps share the
 * stack `opscrew-<addon>`, so its services carry the stack name of the app whose project turned the
 * add-on on (its owner) and a hash of that project's settings: neither holds an address or an
 * account. A run of another project changes only its versions, or takes the stack over once no
 * service of the owner uses it.
 */
import { canonicalJson, sha256Hex } from "@opscrew/core";
import { checkHeadscaleUpgrade, type DeployPlan } from "@opscrew/plan-schema";
import { parse, stringify } from "yaml";
import { swarmHeadscalePolicy } from "./addon-parts";
import type { RenderedSwarmAddonStack, SwarmAddonKind } from "./addons";

/** Service label proving a Swarm stack belongs to an OpsCrew-managed add-on (L2). */
export const SWARM_ADDON_STACK_LABEL = "dev.opscrew.addon-stack";
/** Service label recording the content hash of a managed add-on stack so updates apply in place (L3). */
export const SWARM_ADDON_SPEC_HASH_LABEL = "dev.opscrew.addon-spec-sha256";
/** Service label naming the app's stack whose project owns the add-on's settings. */
export const SWARM_ADDON_OWNER_LABEL = "dev.opscrew.addon-owner";
/** Service label recording the hash of the owner's settings, versions left out. */
export const SWARM_ADDON_SETTINGS_LABEL = "dev.opscrew.addon-settings-sha256";
/** Header marker proving a Swarm add-on stack was created and is managed by OpsCrew. */
export const SWARM_ADDON_MANAGED_MARKER = "# OpsCrew-Managed: swarm-addon";

const RECORD_LABELS = [
  SWARM_ADDON_STACK_LABEL,
  SWARM_ADDON_SPEC_HASH_LABEL,
  SWARM_ADDON_OWNER_LABEL,
  SWARM_ADDON_SETTINGS_LABEL,
];

/** What an add-on's stack says about itself. */
export interface SwarmAddonRecord {
  owner?: string;
  settingsSha256?: string;
  specSha256?: string;
}

interface StackDocument {
  services: Record<
    string,
    { image?: string; environment?: unknown; deploy?: { labels?: Record<string, string> } }
  >;
}

/** The hash of the add-on's settings in `plan`, without its versions. */
export function swarmAddonSettingsSha256(plan: DeployPlan, kind: SwarmAddonKind): string {
  return sha256Hex(canonicalJson({ kind, settings: settingsOf(plan, kind) }));
}

function settingsOf(plan: DeployPlan, kind: SwarmAddonKind): unknown {
  switch (kind) {
    case "monitoring": {
      const { retention, memoryMb } = plan.observability?.monitoring ?? {};
      return { retention, memoryMb };
    }
    case "beszel":
      return { ...plan.observability?.beszel, version: undefined };
    case "grafana-cloud":
      return { ...plan.observability?.grafanaCloud, version: undefined };
    case "gitea":
      return { ...plan.gitea, version: undefined };
    case "headscale":
      return plan.headscale === undefined
        ? undefined
        : {
            ...plan.headscale,
            version: undefined,
            policy: swarmHeadscalePolicy(plan, plan.headscale),
          };
    case "portainer":
      return undefined;
  }
}

/** The stack file of `document` with its record on every service, and the hash of what it deploys. */
export function stampSwarmAddon(
  document: Record<string, unknown>,
  record: { kind: SwarmAddonKind; owner: string; settingsSha256: string },
): { compose: string; specSha256: string } {
  const doc = withoutRecord(document);
  const specSha256 = specOf(doc, record.settingsSha256);
  for (const service of Object.values(doc.services)) {
    service.deploy = {
      ...service.deploy,
      labels: {
        ...service.deploy?.labels,
        [SWARM_ADDON_STACK_LABEL]: record.kind,
        [SWARM_ADDON_SPEC_HASH_LABEL]: specSha256,
        [SWARM_ADDON_OWNER_LABEL]: record.owner,
        [SWARM_ADDON_SETTINGS_LABEL]: record.settingsSha256,
      },
    };
  }
  const header = [
    SWARM_ADDON_MANAGED_MARKER,
    `# Dedicated Docker Swarm add-on stack: opscrew-${record.kind} (shared across apps carrying dev.opscrew.addon.${record.kind}=true).`,
  ].join("\n");
  return { compose: `${header}\n${stringify(doc, { lineWidth: 0 })}`, specSha256 };
}

/** A copy of the stack without what it says about itself. */
function withoutRecord(document: unknown): StackDocument {
  const doc = parse(stringify(document, { lineWidth: 0 })) as StackDocument;
  for (const service of Object.values(doc.services)) {
    const { labels = {}, ...deploy } = service.deploy ?? {};
    const others = Object.entries(labels).filter(([label]) => !RECORD_LABELS.includes(label));
    service.deploy = {
      ...deploy,
      ...(others.length === 0 ? {} : { labels: Object.fromEntries(others) }),
    };
  }
  return doc;
}

const specOf = (doc: StackDocument, settingsSha256: string) =>
  sha256Hex(canonicalJson({ doc, settings: settingsSha256 }));

function parseStack(compose: string | undefined): StackDocument | undefined {
  try {
    const doc = parse(compose ?? "") as StackDocument | null;
    return doc !== null && typeof doc === "object" && typeof doc.services === "object"
      ? doc
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whose settings the stack file `compose` has. Its hash is of what the file holds now, so a file
 * someone changed by hand is another one than its labels say.
 */
export function swarmAddonRecordIn(compose: string | undefined): SwarmAddonRecord {
  const doc = parseStack(compose);
  const labels = Object.values(doc?.services ?? {})[0]?.deploy?.labels ?? {};
  const owner = labels[SWARM_ADDON_OWNER_LABEL];
  const settingsSha256 = labels[SWARM_ADDON_SETTINGS_LABEL];
  return {
    ...(owner === undefined ? {} : { owner }),
    ...(settingsSha256 === undefined ? {} : { settingsSha256 }),
    ...(doc === undefined || settingsSha256 === undefined
      ? {}
      : { specSha256: specOf(withoutRecord(doc), settingsSha256) }),
  };
}

/** The node the stack `compose` keeps its data on, when it has any. */
const dataNodeIn = (compose: string | undefined) =>
  /node\.id == ([a-z0-9]{25})/.exec(compose ?? "")?.[1];

/** A program of an add-on's stack: the version that runs, and the one this project has. */
export interface SwarmAddonVersion {
  name: string;
  runs: string;
  wanted: string;
}

/** Why a stack stays as it is, whatever this project has. */
export type SwarmAddonLeave = { kind: "leave"; owner: string } & (
  | {
      /**
       * It has `owner`'s settings; its data is on another node than this project's; the values its
       * data was made with aren't found; or its file isn't what runs.
       */
      why: "settings" | "node" | "values" | "unread";
    }
  | {
      /** Its versions are newer than this project's, or a step to this project's isn't allowed. */
      why: "newer" | "step";
      versions: SwarmAddonVersion[];
    }
);

/** What a run of one project does to the add-on's stack that is there. */
export type SwarmAddonChange =
  /** It is as this project renders it. */
  | { kind: "same" }
  /** This project owns it: its settings and versions go on. */
  | { kind: "update" }
  /** Another project's settings stay; `compose` is its stack with the newer versions `from → to`. */
  | {
      kind: "versions";
      owner: string;
      compose: string;
      specSha256: string;
      versions: string[];
    }
  /** No service of `owner` uses it any more: this project's settings go on. */
  | { kind: "take-over"; owner: string }
  | SwarmAddonLeave;

/**
 * What the run of the project `own` (its app's stack) does to the stack `live`, which `users` (every
 * app's stack with a running service that uses the add-on) share. Without a record the stack is
 * taken for this project's. Its data may be of the versions that run, so nobody puts older ones on.
 */
export function swarmAddonChange(
  desired: Pick<RenderedSwarmAddonStack, "kind" | "compose" | "specSha256" | "settingsSha256">,
  live: SwarmAddonRecord & { compose?: string | undefined },
  { own, users }: { own: string; users: readonly string[] },
): SwarmAddonChange {
  const owner = live.owner ?? own;
  const mine = owner === own;
  const sameSettings = live.settingsSha256 === desired.settingsSha256;
  if (live.specSha256 === desired.specSha256) return { kind: "same" };
  const versions = compareVersions(live, desired.compose);
  if (versions.older.length > 0) {
    return { kind: "leave", owner, why: "newer", versions: versions.older };
  }
  if (desired.kind === "headscale") {
    const skips = versions.newer.filter(
      ({ name, runs, wanted }) =>
        name === "headscale" && !checkHeadscaleUpgrade(runs, wanted).allowed,
    );
    if (skips.length > 0) return { kind: "leave", owner, why: "step", versions: skips };
  }
  if (mine) return { kind: "update" };
  if (!sameSettings && !users.includes(owner)) {
    // Its data and passwords can be kept only from a stack file that is what runs.
    if (versions.doc === undefined) return { kind: "leave", owner, why: "unread" };
    const node = dataNodeIn(live.compose);
    return node !== undefined && node !== (dataNodeIn(desired.compose) ?? node)
      ? { kind: "leave", owner, why: "node" }
      : { kind: "take-over", owner };
  }
  if (versions.newer.length > 0 && versions.doc !== undefined) {
    const { compose, specSha256 } = stampSwarmAddon(versions.doc, {
      kind: desired.kind,
      owner,
      settingsSha256: live.settingsSha256 ?? "",
    });
    return {
      kind: "versions",
      owner,
      compose,
      specSha256,
      versions: versions.newer.map(({ name, runs, wanted }) => `${name} ${runs} → ${wanted}`),
    };
  }
  return sameSettings ? { kind: "same" } : { kind: "leave", owner, why: "settings" };
}

/**
 * How the images of the stack file `live` compare to those of `desired`. `doc` is the stack with the
 * newer ones, only when the file is what runs.
 */
function compareVersions(
  live: SwarmAddonRecord & { compose?: string | undefined },
  desired: string,
): { newer: SwarmAddonVersion[]; older: SwarmAddonVersion[]; doc?: Record<string, unknown> } {
  const doc = parseStack(live.compose);
  if (doc === undefined) return { newer: [], older: [] };
  const wanted = parseStack(desired)?.services ?? {};
  const newer = new Map<string, SwarmAddonVersion>();
  const older = new Map<string, SwarmAddonVersion>();
  for (const [name, service] of Object.entries(doc.services)) {
    const from = imageParts(service.image);
    const to = imageParts(wanted[name]?.image);
    if (from === undefined || to === undefined || from.repository !== to.repository) continue;
    const order = compareTags(to.tag, from.tag);
    if (order === 0) continue;
    const program = to.repository.replace(/^.*\//, "");
    (order < 0 ? older : newer).set(program, {
      name: program,
      runs: numberOf(from.tag),
      wanted: numberOf(to.tag),
    });
    if (order > 0) service.image = wanted[name]?.image as string;
  }
  const sorted = (found: ReadonlyMap<string, SwarmAddonVersion>) =>
    [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  const runs = swarmAddonRecordIn(live.compose).specSha256 === live.specSha256;
  return {
    newer: sorted(newer),
    older: sorted(older),
    ...(runs ? { doc: doc as unknown as Record<string, unknown> } : {}),
  };
}

function imageParts(ref: string | undefined): { repository: string; tag: string } | undefined {
  const [, repository, tag] = /^(.+?):([^:@/]+)(?:@.+)?$/.exec(ref ?? "") ?? [];
  return repository === undefined || tag === undefined ? undefined : { repository, tag };
}

/** The version a tag names: `1.21.3` of `v1.21.3`, `28.4.0` of `28.4.0-rootless`. */
const numberOf = (tag: string): string => /\d+(?:\.\d+)*/.exec(tag)?.[0] ?? tag;

/** Compares the numbers of two tags (`v1.21.3`, `13.0.2-alpine`), the first that differs. */
function compareTags(a: string, b: string): number {
  const numbers = (tag: string) => numberOf(tag).split(".").map(Number);
  const [left, right] = [numbers(a), numbers(b)];
  for (let at = 0; at < Math.max(left.length, right.length); at += 1) {
    const order = (left[at] ?? 0) - (right[at] ?? 0);
    if (order !== 0) return order;
  }
  return 0;
}

/** Variables of an add-on's stack that hold a setting of the plan, not a value made or given. */
const SETTING_VARIABLES: ReadonlySet<string> = new Set(["GITEA_ADMIN_EMAIL", "GITEA_ROOT_URL"]);

/**
 * The variables of the stack whose value must stay the one it has now, when `change` is made to the
 * stack file `live`: all when only the versions change, and otherwise the passwords and keys OpsCrew
 * made, which its data was made with (Grafana's, Gitea's, Beszel's hub). What the user gives for an
 * account or a hub elsewhere is the project's own. One that `live` doesn't have is named too: without
 * it the change can't be made.
 */
export function keptSwarmAddonVariables(
  change: SwarmAddonChange,
  desired: Pick<RenderedSwarmAddonStack, "kind" | "envKeys">,
  live: string | undefined,
): string[] {
  const has = (key: string) => live?.includes(`\${${key}}`) === true;
  if (change.kind === "versions") return desired.envKeys.filter(has);
  if (change.kind !== "take-over" && change.kind !== "update") return [];
  const made = desired.envKeys.filter((key) => !SETTING_VARIABLES.has(key));
  if (desired.kind === "monitoring" || desired.kind === "gitea") return made;
  // From an agent of a hub elsewhere to a hub here, there is no data yet.
  const hub = "BESZEL_HUB_KEY_SECRET";
  return desired.kind === "beszel" && made.includes(hub) && (!parseStack(live) || has(hub))
    ? made
    : [];
}

/** Where a running service of the stack `compose` holds each variable: its service and setting. */
export function swarmAddonVariableSources(
  compose: string,
): Map<string, { service: string; name: string }> {
  const doc = parseStack(compose);
  const found = new Map<string, { service: string; name: string }>();
  for (const [service, { environment }] of Object.entries(doc?.services ?? {})) {
    for (const [name, value] of Object.entries((environment ?? {}) as Record<string, unknown>)) {
      const variable = /^\$\{([A-Z0-9_]+)\}$/.exec(String(value))?.[1];
      if (variable !== undefined) found.set(variable, { service, name });
    }
  }
  return found;
}

/** The names of the services in the stack file `compose`, which all keep running. */
export const swarmAddonServices = (compose: string): string[] =>
  Object.keys(parseStack(compose)?.services ?? {});

/** Said of a stack whose `owner` doesn't use it: it may only not be deployed yet. */
export const swarmAddonUnusedText = (owner: string): string =>
  `Set up by ${owner}, which has no service here that uses it: it was turned off or removed there, or isn't deployed yet`;

/** What `change` means for the project that set the stack up, for who approves it. */
export function swarmAddonChangeNotes(change: SwarmAddonChange, keepsData: boolean): string[] {
  if (change.kind === "versions") {
    return [
      `Set up by ${change.owner}, whose settings and passwords stay. Only its versions change: ${change.versions.join(", ")}`,
    ];
  }
  if (change.kind !== "take-over") return [];
  return [
    `${swarmAddonUnusedText(change.owner)}. This project's settings replace that project's`,
    ...(keepsData ? [`Its data stays, with the passwords that ${change.owner}'s project has`] : []),
  ];
}

/** Why the stack stays as it is, and what to do about it. */
export function swarmAddonLeftText(addon: SwarmAddonKind, change: SwarmAddonLeave): string {
  const stack = `opscrew-${addon}`;
  const command = (verb: "enable" | "disable", options = "") =>
    addon === "portainer"
      ? `\`opscrew portainer ${verb}\``
      : `\`opscrew addon ${verb} ${addon}${options}\``;
  // The volumes of these were made with passwords of the project that set the stack up.
  const passwords = addon === "monitoring" || addon === "gitea" || addon === "beszel";
  const anew = (volumes: boolean) =>
    `turn it off here with ${command("disable")}, run \`opscrew provision\`, ${volumes ? `delete its volumes (\`${stack}_…\`) on their node, ` : ""}and turn it on again`;
  switch (change.why) {
    case "newer": {
      const { versions } = change;
      const runs = versions.map(
        ({ name, runs, wanted }) => `${name} ${runs}, newer than the ${wanted} this project has`,
      );
      const own = versions.find(({ name }) => name === addon);
      // These keep the version of the plan when they are turned on again.
      const inPlan = addon === "gitea" || addon === "headscale";
      const steps = [
        ...(!inPlan || versions.some((one) => one !== own) ? ["Update OpsCrew"] : []),
        ...(inPlan ? [] : [`run ${command("enable")}`]),
        ...(inPlan && own !== undefined
          ? [
              `set \`${addon}.version\` to ${own.runs} in this project's plan${addon === "headscale" ? ` (or run ${command("enable", ` --headscale-version ${own.runs}`)})` : ""}`,
            ]
          : []),
      ];
      return `${stack} runs ${runs.join(", and ")}, so it stays as it is. ${steps.join(", ").replace(/^s/, "S")}, then run \`opscrew provision\`.`;
    }
    case "step": {
      const [{ runs, wanted } = { runs: "", wanted: "" }] = change.versions;
      const check = checkHeadscaleUpgrade(runs, wanted);
      const next = check.allowed ? undefined : check.nextMinor;
      return `${stack} runs Headscale ${runs}, which can't go to ${wanted} in one step, so it stays as it is. ${next === undefined ? "Set `headscale.version` to a release it can go to" : `Set \`headscale.version\` to a ${next} release`} in this project's plan, run \`opscrew provision\`, then go on to the next.`;
    }
    case "node":
      return `${stack} was set up by ${change.owner} and keeps its data on another node than this project's, so it stays as it is. To start it on this project's node without that data, ${anew(false)}.`;
    case "unread":
      return `${stack} was set up by ${change.owner}, and OpsCrew can't tell what it would change: its stack file is gone, or isn't what runs. So it stays as it is. To set it up from this project${passwords ? ", without its data" : ""}, ${anew(passwords)}.`;
    case "values":
      return `${stack} stays as it is: OpsCrew doesn't find the passwords and keys it was set up with, because the add-on is stopped, or its stack file is gone or was changed. Start it again (in Portainer: Stacks, ${stack}, Start this stack), then run \`opscrew provision\`. If that isn't it, ${anew(passwords)}${passwords ? ": that starts it without its data" : ""}.`;
    case "settings":
      return `${stack} has the settings of ${change.owner}, whose project turned it on, and stays as it is. Change them in that project${addon === "headscale" ? "" : ", set the same ones here"}, or turn it off there: this project's next \`opscrew provision\` then takes it over.`;
  }
}
