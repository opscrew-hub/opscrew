/**
 * The app's storage server in the infrastructure root (feature 076, design 2). A storage server
 * OpsCrew creates gets its volume beside its module call (`extraServerModules`); this adds the
 * volume's size as a root variable and the `storage_volume` output. Either kind of storage server
 * gets the DNS records of its hostname when the plan's DNS is on Cloudflare: the records module
 * called a second time, DNS only, at the server's addresses (a server the user owns: its address
 * from `.opscrew/server.json`, as the own root's records are).
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { usesCloudflare } from "../predicates";
import { CAA_ISSUERS } from "./cloudflare";
import { moduleBlock, type VariableSpec } from "./hcl";
import { addressVariables, type ExtraServerCall, storageVolume } from "./servers";

/** What the storage server adds to a root module. */
export interface StorageServerRoot {
  /** `module "storage_dns"`: the hostname's records; none without them. */
  main: string[];
  variables: VariableSpec[];
  outputs: string[];
  tfvars: Record<string, unknown>;
  /** The vendored modules it uses: the volume's, and the records module. */
  modules: string[];
}

/**
 * The storage server's part of the root of `plan`, whose extra servers OpsCrew creates are
 * `extras`; none without a storage server.
 * - **Created:** the root variable `<server>_volume_gb` (the plan's `volumeGb`, which the
 *   provider's volume module call reads) and `output "storage_volume"`: the volume's id, the path
 *   its server finds it at (`device_path`) and its size.
 * - **The user's own:** no volume; with records, `<server>_server_ipv4` and `_ipv6`, which
 *   OpsCrew passes as `TF_VAR_*` from `.opscrew/server.json`.
 * - **Records (DNS on Cloudflare):** `module "storage_dns"` at `storage.hostname`, DNS only (Caddy
 *   there gets its certificate itself), without `www.`, with Caddy's CAA issuers (none at the zone's
 *   apex, where CAA would bind every name in the zone). With the DNS elsewhere the root has none
 *   (plan, design 2 and question Q1).
 */
export function storageServerRoot(
  plan: DeployPlan,
  extras: readonly ExtraServerCall[],
): StorageServerRoot | undefined {
  const server = plan.servers?.find((candidate) => candidate.storage !== undefined);
  if (server?.storage === undefined) return undefined;
  const { name, storage } = server;
  const created = extras.find((call) => call.name === name);
  const root: StorageServerRoot = { main: [], variables: [], outputs: [], tfvars: {}, modules: [] };
  if (created !== undefined) {
    const volume = storageVolume(created);
    const size = `${created.prefix}volume_gb`;
    root.variables.push({
      name: size,
      type: "number",
      description: `Size in GB of the ${name} ${created.provider.serverNoun}'s volume, which keeps the app's files. It can only grow.`,
    });
    root.tfvars[size] = storage.volumeGb;
    root.outputs.push(
      "# The storage server's volume: its id, the path its server finds it at, and its size in GB.",
      'output "storage_volume" {',
      "  value = {",
      `    volume_id   = module.${volume.call.module}.volume_id`,
      `    device_path = module.${volume.call.module}.device_path`,
      `    size_gb     = var.${size}`,
      "  }",
      "}",
      "",
    );
    root.modules.push(volume.spec.name);
  }
  if (!usesCloudflare(plan)) return root;
  const own = `${name}_` as const;
  const addresses: (readonly [string, string])[] =
    created === undefined
      ? [
          ["ipv4", `var.${own}server_ipv4`],
          ["ipv6", `var.${own}server_ipv6`],
          ["ipv6_record", `var.${own}server_ipv6 != null`],
        ]
      : [
          ["ipv4", `module.${created.module}.ipv4_address`],
          ["ipv6", `module.${created.module}.ipv6_address`],
        ];
  if (created === undefined) root.variables.push(...addressVariables(own, `the ${name} server`));
  const { zone } = plan.dns;
  const issuers = zone === undefined || storage.hostname === zone ? [] : CAA_ISSUERS.caddy;
  root.main.push(
    ...moduleBlock({
      comment: ["# The storage server's name, DNS only: Caddy there gets its certificate itself."],
      name: "storage_dns",
      source: "cloudflare-dns",
      args: [
        ["zone_id", "var.cloudflare_zone_id"],
        ["domain", JSON.stringify(storage.hostname)],
        ...addresses,
        ["proxied", "false"],
        ["www", "false"],
        ["caa_issuers", `[${issuers.map((issuer) => JSON.stringify(issuer)).join(", ")}]`],
      ],
    }),
  );
  root.modules.push("cloudflare-dns");
  return root;
}
