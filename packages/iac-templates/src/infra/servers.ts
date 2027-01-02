import type {
  CloudProviderDefinition,
  ProviderVolumeCall,
  ProviderVolumeModuleSpec,
  VariablePrefix,
} from "@opscrew/contracts";
import {
  APP_SERVER,
  type CloudProvider,
  type DeployPlan,
  type StorageServer,
} from "@opscrew/plan-schema";
import { cloudProvider, ordersInLocation } from "@opscrew/providers";
import { sharesWebFromCloudflare, usesCompactEdgeCidrs } from "../predicates";
import type { RenderContext } from "../types";
import { moduleBlock, type VariableSpec } from "./hcl";
import { movedBlocks } from "./moved";

/** A cloud server's settings the root module passes to its module. */
interface ServerSettings {
  provider: CloudProvider;
  location: string;
  serverType: string;
  image?: string | undefined;
  backups: boolean;
}

/** An extra cloud server of the plan (`plan.servers`), rendered as `module "server_<name>"`. */
export interface ExtraServerCall {
  name: string;
  module: string;
  prefix: VariablePrefix;
  target: ServerSettings;
  provider: CloudProviderDefinition;
  /** Present when the server is the app's storage server (feature 076). */
  storage?: StorageServer;
}

/** The prefix of an extra server's own root variables: `<name>_`. */
function extraServerPrefix(name: string): VariablePrefix {
  return `${name}_`;
}

/**
 * The root module's variables that hold the extra server `name`'s location and server type, as
 * `terraform.tfvars.json` holds them once provision rendered the server.
 */
export function extraServerVariables(name: string): { location: string; serverType: string } {
  return serverVariableNames(extraServerPrefix(name));
}

/** The root module's variables that hold the app server's location and server type (no prefix). */
export function appServerVariables(): { location: string; serverType: string } {
  return serverVariableNames("");
}

/** The names {@link serverTfvars} writes a server's location and server type under. */
function serverVariableNames(prefix: VariablePrefix): { location: string; serverType: string } {
  return { location: `${prefix}location`, serverType: `${prefix}server_type` };
}

/** The plan's extra servers OpsCrew creates, in plan order; servers the user owns have none. */
export function extraServerCalls(plan: DeployPlan): ExtraServerCall[] {
  return (plan.servers ?? []).flatMap(({ name, target, storage }) =>
    target.provider === "own"
      ? []
      : [
          {
            name,
            module: `server_${name}`,
            prefix: extraServerPrefix(name),
            target,
            provider: cloudProvider(target.provider),
            ...(storage === undefined ? {} : { storage }),
          },
        ],
  );
}

/**
 * The server OpsCrew creates for an own target (`target.created`, ADR 0029 D15), rendered as
 * `module "server"` of the own root and then set up as a server the user owns.
 */
export interface CreatedServerCall {
  provider: CloudProviderDefinition;
  serverType: string;
  /** The plan's image, or the provider's default image. */
  image: string;
  /**
   * Where the user ordered the server, for a provider whose servers are ordered in its portal and
   * adopted (`terraform.connectorServerAdoption`, ADR 0029 D14); none for any other.
   */
  location?: string;
}

/**
 * The own target's created server; none for any other target, or an own server OpsCrew didn't
 * create.
 * @throws Error when a server ordered in a declared location has no `target.created.location`,
 * or an own-hardware created server has one.
 */
export function createdServerCall(plan: DeployPlan): CreatedServerCall | undefined {
  const { target } = plan;
  if (target.provider !== "own" || target.created === undefined) return undefined;
  const { created } = target;
  const provider = cloudProvider(created.provider);
  const call = {
    provider,
    serverType: created.serverType,
    image: created.image ?? provider.offering.defaultImage,
  };
  if (!ordersInLocation(provider.id)) {
    if (created.location === undefined) return call;
    throw new Error(
      `opscrew/plan.yaml has a target.created.location for the ${provider.displayName} ${provider.serverNoun} OpsCrew creates, but only a server you ordered in its provider's portal has one: run \`opscrew design\` again.`,
    );
  }
  if (created.location === undefined) {
    throw new Error(
      provider.terraform.connectorServerAdoption === true
        ? `opscrew/plan.yaml has no target.created.location for the ${provider.displayName} ${provider.serverNoun} you ordered: run \`opscrew design\` again, which records it.`
        : `opscrew/plan.yaml has no target.created.location for the ${provider.displayName} ${provider.serverNoun} OpsCrew orders: run \`opscrew design\` again, which records it.`,
    );
  }
  return { ...call, location: created.location };
}

/**
 * Passed only as `TF_VAR_<name>` from `.opscrew/server.json`, never written to a committed file:
 * the created server's address and gateway, and the admin login's public key (074 design 5).
 */
const CREATED_PASSED: readonly (readonly [string, string])[] = [
  [
    "created_address",
    "IPv4 address of the server OpsCrew creates, with its prefix (for example 192.0.2.10/24), or dhcp.",
  ],
  ["created_gateway", "IPv4 gateway of the server OpsCrew creates; empty with dhcp."],
  [
    "admin_ssh_public_key",
    "Public half of the admin login OpsCrew records for the server it creates, which the host plans set it up with.",
  ],
];

/**
 * Passed only as `TF_VAR_<name>` from `.opscrew/server.json`, never written to a committed file:
 * the id and addresses of a server the user ordered in its provider's portal, which provision
 * reads from the provider's API before the plan (ADR 0029, D14). The IPv6 address may be null.
 */
const ADOPTED_PASSED: readonly (readonly [string, string, string?])[] = [
  [
    "adopted_server_id",
    "The provider's numeric id of the server you ordered, which OpsCrew adopts once the plan is approved.",
  ],
  ["adopted_ipv4", "Public IPv4 address of the server you ordered, as its provider reports it."],
  [
    "adopted_ipv6",
    "Public IPv6 address of the server you ordered as its provider reports it, or null when it has none.",
    "null",
  ],
];

/**
 * Passed only as `TF_VAR_<name>` before the plan, never written to a committed file: the admin
 * login's public key and the provider's resolved image id for a host-plan server OpsCrew orders in
 * a declared provider location (OVHcloud VPS).
 */
const ORDERED_PASSED: readonly (readonly [string, string, string?])[] = [
  [
    "admin_ssh_public_key",
    "Public half of the admin login OpsCrew records for the server it orders, which the rebuild plan installs for OpsCrew's host plans.",
  ],
  [
    "created_image_id",
    "Provider image id resolved after the order plan (empty on the initial order plan, set on the rebuild plan), so the plan hash holds it.",
  ],
];

/**
 * The created server's variables: its `server_type` and `image` (in `terraform.tfvars.json`, from
 * `target.created`), with its `location` for a server ordered in a declared location, and the ones
 * OpsCrew passes as `TF_VAR_*` only ({@link CREATED_PASSED} on own hardware, {@link ADOPTED_PASSED}
 * for a portal-ordered adopted server, or {@link ORDERED_PASSED} for a provider-ordered server).
 */
export function createdServerVariables(call: CreatedServerCall): VariableSpec[] {
  const { location, serverType } = appServerVariables();
  const kept =
    call.location === undefined ? [serverType, "image"] : [location, serverType, "image"];
  const adopted = call.provider.terraform.connectorServerAdoption === true;
  const passed =
    call.location === undefined ? CREATED_PASSED : adopted ? ADOPTED_PASSED : ORDERED_PASSED;
  return [
    ...serverVariables({ prefix: "", provider: call.provider }).filter(({ name }) =>
      kept.includes(name),
    ),
    ...passed.map(([name, description, value]) => ({
      name,
      type: "string",
      description: `${description} OpsCrew passes it as TF_VAR_${name} from .opscrew/server.json; it is never written to a committed file.`,
      ...(value !== undefined ? { default: value } : {}),
    })),
  ];
}

/** The values of the created server's `server_type` and `image`, and its `location` when it has one. */
export function createdServerTfvars(call: CreatedServerCall): Record<string, unknown> {
  const { location, serverType } = appServerVariables();
  return {
    ...(call.location !== undefined ? { [location]: call.location } : {}),
    [serverType]: call.serverType,
    image: call.image,
  };
}

/**
 * CIDRs allowed to reach ports 80/443: compact edge CIDRs when proxied and restricted, Cloudflare's
 * with `target.sharedWeb`, else open.
 * @throws Error with `target.sharedWeb` and no ranges: the ports never open to everyone instead.
 */
export function httpAllowedCidrs(plan: DeployPlan, ctx: RenderContext): string[] {
  if (sharesWebFromCloudflare(plan)) {
    const cloudflare = ctx.cloudflareRanges ?? [];
    if (cloudflare.length > 0) return [...cloudflare];
    throw new Error(
      "target.sharedWeb needs Cloudflare's IP ranges to render the server's firewall",
    );
  }
  const ranges = ctx.edgeRanges ?? ctx.cloudflareRanges;
  if (usesCompactEdgeCidrs(plan) && ranges && ranges.length > 0) return [...ranges];
  return ["0.0.0.0/0", "::/0"];
}

/** `provider "<name>" {}` with where its credentials come from, followed by a blank line (comment only for `builtinOnly` providers, ADR 0029 D14). */
export function providerBlock({ terraform }: CloudProviderDefinition): string[] {
  if (terraform.builtinOnly) return [`# ${terraform.credentialsComment}`, ""];
  return [`# ${terraform.credentialsComment}`, `provider "${terraform.provider.name}" {}`, ""];
}

/** The root variable and module argument of the scheduled check's key line. */
const CHECK_KEY_LINE = "check_key_line";

/** `check_key_line = var.check_key_line` when the root has the scheduled check's key. */
export function checkKeyArgument(checkKey: boolean): (readonly [string, string])[] {
  return checkKey ? [[CHECK_KEY_LINE, `var.${CHECK_KEY_LINE}`]] : [];
}

export function meshSshArgument(
  plan: DeployPlan,
  provider: CloudProviderDefinition,
): (readonly [string, string])[] {
  if (provider.texts.secops.firewallCheck !== "server" || plan.network?.mesh === undefined) {
    return [];
  }
  return [["mesh_ssh_port", "22"]];
}

/** `wireguard_port = <port>` for a member of the plan's private network; none without one. */
export function wireguardArgument(plan: DeployPlan, member: string): (readonly [string, string])[] {
  const port = plan.network?.members.find((m) => m.name === member)?.port;
  return port === undefined ? [] : [["wireguard_port", String(port)]];
}

/**
 * `wireguard_port = <port>` for the old app server during a move: its member of the private
 * network until `--finish` (`retarget.from.member`); none without one.
 */
export function previousWireguardArgument(plan: DeployPlan): (readonly [string, string])[] {
  const port = plan.retarget?.from.member?.port;
  return port === undefined ? [] : [["wireguard_port", String(port)]];
}

/**
 * A server's own variables: `location`, `server_type`, `image`, `backups` and, when its module
 * has the switch, `delete_protection`, under its prefix. `label` names the server in the descriptions:
 * `previous` for `module "server_previous"`, an extra server's name, none for the app's server.
 */
export function serverVariables(
  { prefix, provider }: { prefix: VariablePrefix; provider: CloudProviderDefinition },
  label?: string,
): VariableSpec[] {
  const { descriptions, deleteProtectionVariable } = provider.terraform;
  const describe = (text: string) =>
    label === undefined
      ? text
      : `${text.replace(/\.$/, "")} of the ${label} ${provider.serverNoun}.`;
  const specs: VariableSpec[] = [
    { name: "location", type: "string", description: describe(descriptions.location) },
    {
      name: "server_type",
      type: "string",
      description: describe(descriptions.serverType),
    },
    { name: "image", type: "string", description: describe("Operating system image.") },
    { name: "backups", type: "bool", description: describe(descriptions.backups) },
  ];
  if (deleteProtectionVariable) {
    specs.push({
      name: "delete_protection",
      type: "bool",
      description:
        label === "previous"
          ? "Protect the previous server against accidental deletion and rebuilds; `opscrew retarget --finish` passes false."
          : `Protect the ${label === undefined ? "" : `${label} `}server against accidental deletion and rebuilds; \`opscrew destroy\` passes false.`,
      default: "true",
    });
  }
  return specs.map((spec) => ({ ...spec, name: `${prefix}${spec.name}` }));
}

/**
 * The root variables of the providers of `servers` (ADR 0029, D11), each declared once: a string
 * with its description and no default, whose value OpsCrew passes only as `TF_VAR_<name>` and never
 * writes to `terraform.tfvars.json`. Not sensitive: a takeover's `import` id reads it, and the
 * engines refuse a sensitive one there. None for providers without root variables.
 */
export function rootVariables(
  servers: readonly { provider: CloudProviderDefinition }[],
): VariableSpec[] {
  const specs = new Map<string, VariableSpec>();
  for (const { provider } of servers) {
    for (const { name, description } of provider.terraform.rootVariables ?? []) {
      specs.set(name, { name, type: "string", description });
    }
  }
  return [...specs.values()];
}

/**
 * The variables of a server OpsCrew does not create, which the DNS records point at:
 * `<prefix>server_ipv4` and `<prefix>server_ipv6` (null without IPv6). The CLI passes them as
 * `TF_VAR_*` from `.opscrew/server.json`; they are never written to a committed file. `what`
 * names the server in the descriptions, for example `your server`.
 */
export function addressVariables(prefix: VariablePrefix, what: string): VariableSpec[] {
  const passed = (name: string) =>
    `OpsCrew passes it as TF_VAR_${name} from .opscrew/server.json; it is never written to a committed file.`;
  return [
    {
      name: `${prefix}server_ipv4`,
      type: "string",
      description: `Public IPv4 address of ${what}. ${passed(`${prefix}server_ipv4`)}`,
    },
    {
      name: `${prefix}server_ipv6`,
      type: "string",
      description: `Public IPv6 address of ${what}, or null when it has none (no AAAA record). ${passed(`${prefix}server_ipv6`)}`,
      default: "null",
    },
  ];
}

/** A server's own variable values (`delete_protection` keeps its default). */
export function serverTfvars(
  prefix: VariablePrefix,
  target: ServerSettings,
): Record<string, unknown> {
  const names = serverVariableNames(prefix);
  return {
    [names.location]: target.location,
    [names.serverType]: target.serverType,
    [`${prefix}image`]: target.image,
    [`${prefix}backups`]: target.backups,
  };
}

/** The deploy key, the scheduled check's key line (when given) and the SSH CIDRs every server shares. */
export function keyVariables(checkKey: boolean): VariableSpec[] {
  return [
    {
      name: "deploy_ssh_public_key",
      type: "string",
      description: "Public half of the deploy key.",
    },
    ...(checkKey
      ? [
          {
            name: CHECK_KEY_LINE,
            type: "string",
            description:
              "The scheduled check's line for the deploy user's authorized_keys (its key, restricted to OpsCrew's read-only command for the disk and the scheduled snapshots), written at a new server's first boot.",
          },
        ]
      : []),
    {
      name: "ssh_allowed_cidrs",
      type: "list(string)",
      description: "Networks allowed to reach SSH.",
    },
  ];
}

/**
 * The values of {@link keyVariables}; without the scheduled check's key line when `checkKey` is
 * false (a server whose first boot isn't OpsCrew's never gets it from the root).
 */
export function keyTfvars(
  plan: DeployPlan,
  ctx: RenderContext,
  checkKey = true,
): Record<string, unknown> {
  return {
    deploy_ssh_public_key: ctx.deploySshPublicKey.trim(),
    ...(ctx.checkKeyLine === undefined || !checkKey ? {} : { [CHECK_KEY_LINE]: ctx.checkKeyLine }),
    ssh_allowed_cidrs: plan.security.sshAllowedCidrs,
  };
}

/**
 * Which server modules the root holds, for where the extra servers get the deploy key (and
 * DigitalOcean's app tag) from. Without a move only `server` is set.
 */
export interface SharedLayout {
  /** The provider of `module "server"`, when it is a server module. */
  server?: CloudProvider | undefined;
  /** The provider of `module "server_previous"`, when it is a server module. */
  previous?: CloudProvider | undefined;
  /**
   * A move before `--finish` (both sides in the root): `module "server"` is the new server, which
   * holds no key or tag of its own while extra servers on its provider use the root's.
   */
  bothSides: boolean;
  /** The layout of `--finish`: the old side has gone and the root becomes the final one. */
  finishing: boolean;
  /** At `--finish`, the old side's cloud provider, whose server module goes. */
  leaving?: CloudProvider | undefined;
  /** Where that module's resources are in the state: a lost server's were never renamed (105). */
  leavingFrom?: "server" | "server_previous" | undefined;
  /** The provider whose key and tag the root holds although no extra server there is left (105). */
  kept?: CloudProvider | undefined;
}

/** The provider whose key and tag the root goes on holding for no extra server's sake, if any. */
export function keptInRoot(layout: SharedLayout): CloudProvider | undefined {
  return layout.finishing && layout.kept === layout.server ? undefined : layout.kept;
}

/**
 * The resources a provider's deploy key and app tag are, in the root and in a server module: the
 * addresses of the resources its `extraShared` creates.
 */
export function sharedResources(provider: CloudProvider): string[] {
  return cloudProvider(provider).terraform.extraShared.resources.flatMap((line) => {
    const resource = /^resource "(\w+)" "(\w+)" \{$/.exec(line);
    return resource ? [`${resource[1]}.${resource[2]}`] : [];
  });
}

/** The deploy key and DigitalOcean's app tag a server module holds, for extra servers beside it. */
function moduleShared(module: "server" | "server_previous") {
  return { sshKeyId: `module.${module}.ssh_key_id`, appTag: `module.${module}.app_tag_name` };
}

/**
 * Where the extra servers on `provider` get the deploy key and app tag: the server module on it
 * that holds them (`server_previous` during a move, `server` otherwise), else the root, which
 * also holds them for the new `module "server"` while a move has both sides.
 */
function sharedSource(
  layout: SharedLayout,
  provider: CloudProvider,
): "server" | "server_previous" | "root" {
  if (provider === layout.previous) return "server_previous";
  if (provider === layout.server && !layout.bothSides) return "server";
  return "root";
}

/**
 * The arguments that give `module "server"` the root's deploy key and app tag: during a move with
 * both sides, when extra servers on its provider use them, or used them until they were given up
 * (both providers refuse the same key twice, and a DigitalOcean tag is deleted from every Droplet
 * with it). None otherwise.
 */
export function borrowedShared(
  calls: readonly ExtraServerCall[],
  layout: SharedLayout,
): { sshKeyId: string; appTag?: string } | undefined {
  const provider = layout.server;
  const used = layout.kept === provider || calls.some((call) => call.target.provider === provider);
  if (!layout.bothSides || !used) return undefined;
  return provider === undefined ? undefined : cloudProvider(provider).terraform.extraShared;
}

/**
 * Where in `provider`'s server module the root hands its shared `resource` over: at the address
 * the module declares it (`[0]`, as it has a count). A module that takes that address from another
 * one by a `moved` block of its own gets the resource there instead, and its block does the rest:
 * the engines refuse two blocks with one target.
 */
function intoModule(provider: CloudProvider, resource: string): string {
  const own = Object.values(cloudProvider(provider).terraform.module.files).flatMap(movedBlocks);
  let address = `${resource}[0]`;
  for (const _ of own) address = own.find(({ to }) => to === address)?.from ?? address;
  return address;
}

/**
 * The `moved` blocks of `--finish` for the deploy key and app tag the extra servers keep using:
 * the old server module's go to the root (the extra servers on its provider use the root's from
 * now on), and the root's go to the new `module "server"` (which holds them from now on). Nothing
 * is deleted from under the extra servers.
 */
export function sharedMoves(calls: readonly ExtraServerCall[], layout: SharedLayout): string[] {
  if (!layout.finishing) return [];
  const used = (provider: CloudProvider | undefined) =>
    provider !== undefined && calls.some((call) => call.target.provider === provider);
  const moved = (from: string, to: string) => [
    "moved {",
    `  from = ${from}`,
    `  to   = ${to}`,
    "}",
  ];
  const lines: string[] = [];
  if (used(layout.leaving)) {
    lines.push(
      "# The old server's deploy key (and app tag) stay for the extra servers on its provider.",
      ...sharedResources(layout.leaving as CloudProvider).flatMap((resource) =>
        moved(`module.${layout.leavingFrom ?? "server_previous"}.${resource}[0]`, resource),
      ),
      "",
    );
  }
  const kept = layout.kept !== undefined && layout.kept === layout.server;
  if (kept || used(layout.server)) {
    lines.push(
      used(layout.server)
        ? "# The new server holds the deploy key (and app tag) the extra servers on its provider use."
        : "# The new server holds the deploy key (and app tag) that servers given up there used.",
      ...sharedResources(layout.server as CloudProvider).flatMap((resource) =>
        moved(resource, `module.server.${intoModule(layout.server as CloudProvider, resource)}`),
      ),
      "",
    );
  }
  return lines;
}

/**
 * The extra servers' module blocks: named `<app>-<name>`, no web traffic, the network's port. The
 * storage server serves the web to all instead, takes its volume's id (`volumeIds`, for a provider
 * whose server takes the attachment) and has `module "volume_<name>"` after it (feature 076).
 * Each gets the deploy key and DigitalOcean app tag where {@link sharedSource} says; on a provider
 * no server module holds them the root creates both once, before the modules, so removing or
 * reordering an extra server never deletes or moves them.
 */
export function extraServerModules(
  plan: DeployPlan,
  calls: readonly ExtraServerCall[],
  layout: SharedLayout,
  checkKey: boolean,
  loadBalancer?: {
    serverFirewallArg?: readonly [string, string];
    serverFirewallExtraArgs?: readonly (readonly [string, string])[];
  },
  privateNetworkArguments?: (module: string) => readonly (readonly [string, string])[],
): string[] {
  const kept = keptInRoot(layout);
  const roots = new Set([
    ...calls
      .filter((call) => sharedSource(layout, call.target.provider) === "root")
      .map((call) => call.provider),
    ...(kept === undefined ? [] : [cloudProvider(kept)]),
  ]);
  const webCopies = new Set(plan.app.servers ?? []);
  return [
    ...[...roots].flatMap((provider) => provider.terraform.extraShared.resources),
    ...calls.flatMap((call) => {
      const source = sharedSource(layout, call.target.provider);
      const shared = source === "root" ? call.provider.terraform.extraShared : moduleShared(source);
      const isWebCopy = webCopies.has(call.name);
      const lbFirewallArg =
        isWebCopy && loadBalancer?.serverFirewallArg !== undefined
          ? [loadBalancer.serverFirewallArg, ...(loadBalancer.serverFirewallExtraArgs ?? [])]
          : [];
      const volume = call.storage === undefined ? undefined : storageVolume(call);
      const noun = call.provider.serverNoun;
      return [
        ...moduleBlock({
          comment:
            volume === undefined
              ? [
                  `# The ${call.name} ${noun}: no web traffic, only its services on the private network.`,
                ]
              : [
                  `# The ${call.name} ${noun}: the storage server, its files on the volume below. Its web ports are open`,
                  "# to all: its name is DNS only.",
                ],
          name: call.module,
          source: call.provider.terraform.module.name,
          args: [
            ...call.provider.terraform.moduleArguments({
              prefix: call.prefix,
              extra: call.name,
              ...(shared.appTag === undefined ? {} : { appTag: shared.appTag }),
              ...(volume === undefined
                ? {}
                : { volumeIds: `[module.${volume.call.module}.volume_id]` }),
            }),
            ...(volume === undefined
              ? [["web", "false"] as const]
              : [
                  ["web", "true"] as const,
                  ["http_allowed_cidrs", '["0.0.0.0/0", "::/0"]'] as const,
                ]),
            ...lbFirewallArg,
            ...(privateNetworkArguments?.(call.module) ?? []),
            ...wireguardArgument(plan, call.name),
            ...meshSshArgument(plan, call.provider),
            ["ssh_key_id", shared.sshKeyId],
            ...checkKeyArgument(checkKey),
          ],
        }),
        ...(volume === undefined
          ? []
          : moduleBlock({
              comment: [
                `# The ${call.name} ${noun}'s volume, a module of its own: replacing the ${noun} moves only the`,
                "# attachment, and the files stay.",
              ],
              name: volume.call.module,
              source: volume.spec.name,
              args: volume.spec.arguments(volume.call),
            })),
      ];
    }),
  ];
}

/**
 * The volume of the storage server `call` (ADR 0029, D16): its provider's volume module, and the
 * names its call is rendered from (`module "volume_<server>"`, beside `module "server_<server>"`).
 * @throws Error for a provider without one (plan-schema and design refuse such a plan first).
 */
export function storageVolume(call: ExtraServerCall): {
  spec: ProviderVolumeModuleSpec;
  call: ProviderVolumeCall;
} {
  const spec = call.provider.terraform.volumeModule;
  if (spec === undefined) {
    throw new Error(
      `${call.provider.displayName} has no volume OpsCrew can attach, so the storage server "${call.name}" can't be created there: run \`opscrew design\`, which says what to do instead.`,
    );
  }
  return {
    spec,
    call: {
      prefix: call.prefix,
      server: call.name,
      module: `volume_${call.name}`,
      serverModule: call.module,
    },
  };
}

/**
 * The app server's encrypted data volume (feature 081, T8112): `module "volume_app"` beside
 * `module "server"`, `var.volume_gb`, and `output "crypt_volume"`. Undefined unless
 * `plan.dataEncryption?.backing === "volume"`.
 * @throws Error when the app server's provider declares no `volumeModule`.
 */
export function appCryptVolume(
  plan: DeployPlan,
  server: { slot: string; prefix: VariablePrefix; provider: CloudProviderDefinition } | undefined,
):
  | {
      spec: ProviderVolumeModuleSpec;
      call: ProviderVolumeCall;
      sizeVar: string;
      sizeGb: number;
      serverNoun: string;
      main: string[];
      variables: VariableSpec[];
      outputs: string[];
      tfvars: Record<string, unknown>;
    }
  | undefined {
  if (plan.dataEncryption?.backing !== "volume" || server === undefined) return undefined;
  const spec = server.provider.terraform.volumeModule;
  if (spec === undefined) {
    throw new Error(
      `${server.provider.displayName} has no volume OpsCrew can attach, so dataEncryption.backing "volume" can't be provisioned there: run \`opscrew design\` to switch to file backing.`,
    );
  }
  const call: ProviderVolumeCall = {
    prefix: server.prefix,
    server: APP_SERVER,
    module: "volume_app",
    serverModule: server.slot,
  };
  const sizeVar = `${server.prefix}volume_gb`;
  const sizeGb = plan.dataEncryption.sizeGb;
  const noun = server.provider.serverNoun;
  return {
    spec,
    call,
    sizeVar,
    sizeGb,
    serverNoun: noun,
    main: moduleBlock({
      comment: [
        `# The app ${noun}'s encrypted data volume, a module of its own: replacing the ${noun} moves only`,
        "# the attachment, and the encrypted data stays.",
      ],
      name: call.module,
      source: spec.name,
      args: spec.arguments(call),
    }),
    variables: [
      {
        name: sizeVar,
        type: "number",
        description: `Size in GB of the app ${noun}'s encrypted data volume. It can only grow.`,
      },
    ],
    outputs: [
      "# The app's encrypted data volume: its id, the path the server finds it at, and its size in GB.",
      'output "crypt_volume" {',
      "  value = {",
      `    volume_id   = module.${call.module}.volume_id`,
      `    device_path = module.${call.module}.device_path`,
      `    size_gb     = var.${sizeVar}`,
      "  }",
      "}",
      "",
    ],
    tfvars: { [sizeVar]: sizeGb },
  };
}

/** `output "extra_servers"`: each extra server's addresses, id and name; none without one. */
export function extraServersOutput(calls: readonly ExtraServerCall[]): string[] {
  if (calls.length === 0) return [];
  return [
    "# The app's extra servers (the plan's servers) by name.",
    'output "extra_servers" {',
    "  value = {",
    ...calls.flatMap(({ name, module }) => [
      `    ${name} = {`,
      `      ipv4 = module.${module}.ipv4_address`,
      `      ipv6 = module.${module}.ipv6_address`,
      `      id   = module.${module}.server_id`,
      `      name = module.${module}.server_name`,
      "    }",
    ]),
    "  }",
    "}",
    "",
  ];
}
