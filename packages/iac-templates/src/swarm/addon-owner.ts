/**
 * Whose settings an add-on's stack on a Docker Swarm has (Feature 113, FR-11318). Apps share the
 * stack `opscrew-<addon>`, so its services carry the stack name of the app whose project turned the
 * add-on on (its owner) and a hash of that project's settings: neither holds an address or an
 * account. A run of another project changes only its versions, or takes the stack over once no
 * service of the owner uses it.
 */
import { canonicalJson, sha256Hex } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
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
  /**
   * It stays as it is: it has `owner`'s settings, versions newer than this project's, or its data on
   * another node than this project's.
   */
  | { kind: "leave"; owner: string; why: "settings" | "newer" | "node" };

/**
 * What the run of the project `own` (its app's stack) does to the stack `live`, which `users` (every
 * app's stack with a running service that uses the add-on) share. Without a record the stack is
 * taken for this project's.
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
  const shared = users.some((user) => user !== own);
  const versions = compareVersions(live, desired.compose);
  if (mine) {
    return shared && versions.older ? { kind: "leave", owner, why: "newer" } : { kind: "update" };
  }
  if (!sameSettings && !users.includes(owner)) {
    // Its data and passwords can be kept only from a stack file that is what runs.
    if (versions.doc === undefined) return { kind: "leave", owner, why: "settings" };
    const node = dataNodeIn(live.compose);
    return node !== undefined && node !== (dataNodeIn(desired.compose) ?? node)
      ? { kind: "leave", owner, why: "node" }
      : { kind: "take-over", owner };
  }
  if (versions.newer.length > 0 && !versions.older && versions.doc !== undefined) {
    const { compose, specSha256 } = stampSwarmAddon(versions.doc, {
      kind: desired.kind,
      owner,
      settingsSha256: live.settingsSha256 ?? "",
    });
    return { kind: "versions", owner, compose, specSha256, versions: versions.newer };
  }
  if (!sameSettings) return { kind: "leave", owner, why: "settings" };
  return versions.older ? { kind: "leave", owner, why: "newer" } : { kind: "same" };
}

/** How the images of the stack `live` compare to those of `desired`, and the stack with the newer. */
function compareVersions(
  live: SwarmAddonRecord & { compose?: string | undefined },
  desired: string,
): { newer: string[]; older: boolean; doc?: Record<string, unknown> } {
  const doc = parseStack(live.compose);
  // A stack file that isn't what runs says nothing.
  if (doc === undefined || swarmAddonRecordIn(live.compose).specSha256 !== live.specSha256) {
    return { newer: [], older: false };
  }
  const wanted = parseStack(desired)?.services ?? {};
  const newer = new Set<string>();
  let older = false;
  for (const [name, service] of Object.entries(doc.services)) {
    const from = imageParts(service.image);
    const to = imageParts(wanted[name]?.image);
    if (from === undefined || to === undefined || from.repository !== to.repository) continue;
    const order = compareTags(to.tag, from.tag);
    if (order < 0) older = true;
    if (order > 0) {
      newer.add(`${to.repository} ${from.tag} → ${to.tag}`);
      service.image = wanted[name]?.image as string;
    }
  }
  return { newer: [...newer].sort(), older, doc: doc as unknown as Record<string, unknown> };
}

function imageParts(ref: string | undefined): { repository: string; tag: string } | undefined {
  const [, repository, tag] = /^(.+?):([^:@/]+)(?:@.+)?$/.exec(ref ?? "") ?? [];
  return repository === undefined || tag === undefined ? undefined : { repository, tag };
}

/** Compares the numbers of two tags (`v1.21.3`, `13.0.2-alpine`), the first that differs. */
function compareTags(a: string, b: string): number {
  const numbers = (tag: string) => (/\d+(?:\.\d+)*/.exec(tag)?.[0] ?? "").split(".").map(Number);
  const [left, right] = [numbers(a), numbers(b)];
  for (let at = 0; at < Math.max(left.length, right.length); at += 1) {
    const order = (left[at] ?? 0) - (right[at] ?? 0);
    if (order !== 0) return order;
  }
  return 0;
}

/** Variables of an add-on's stack that hold a setting of the plan, not a value made or given. */
const SETTING_VARIABLES: ReadonlySet<string> = new Set(["GITEA_ROOT_URL"]);

/**
 * The variables of the stack whose value stays the one it has now, when `change` is made to the
 * stack file `live`: all when only the versions change, and otherwise the passwords and keys OpsCrew
 * made, which its data was made with (Grafana's, Gitea's, Beszel's hub). What the user gives for an
 * account or a hub elsewhere is the project's own.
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
  const withData =
    desired.kind === "monitoring" ||
    desired.kind === "gitea" ||
    (desired.kind === "beszel" && made.includes("BESZEL_HUB_KEY_SECRET"));
  return withData && made.every(has) ? made : [];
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
export function swarmAddonLeftText(
  addon: SwarmAddonKind,
  change: Extract<SwarmAddonChange, { kind: "leave" }>,
): string {
  const stack = `opscrew-${addon}`;
  switch (change.why) {
    case "newer":
      return `${stack} runs newer versions than this project has, and other apps use it, so it stays as it is. Update OpsCrew and run \`opscrew addon enable ${addon}\` here to take the current versions.`;
    case "node":
      return `${stack} was set up by ${change.owner} and keeps its data on another node than this project's, so it stays as it is. Change its settings from the project of ${change.owner}.`;
    case "settings":
      return `${stack} has the settings of ${change.owner}, whose project turned it on, and stays as it is. Change them in that project, or set the same ones here.`;
  }
}
