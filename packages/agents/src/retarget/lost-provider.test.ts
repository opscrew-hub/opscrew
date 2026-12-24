/** What of each provider's server module a plan without the lost server may delete (feature 105). */
import { type CloudProvider, isCloudProvider } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { isLeftoverResource, isServerOf, isServerResource, leftBy } from "./lost-provider";

/** The resources of a provider's module, as a plan or the state names them. */
const resourcesOf = (provider: (typeof CLOUD_PROVIDERS)[number]) =>
  Object.values(provider.terraform.module.files)
    .flatMap((text) => [...text.matchAll(/^resource "(\w+)" "(\w+)"/gm)])
    .map(([, type = "", name = ""]) => ({ address: `module.server.${type}.${name}`, type }));

/** Kept back on purpose: it holds the server's disks, so the user deletes it. */
const HOLDS_DATA = ["ionoscloud_datacenter"];

describe("what a lost server leaves at its provider", () => {
  it.each(CLOUD_PROVIDERS.map((provider) => [provider.id, provider] as const))(
    "%s: every resource of its module is its server, a leftover, or kept back by name",
    (id, provider) => {
      const resources = resourcesOf(provider);
      const servers = resources.filter(isServerResource);
      expect(servers).toHaveLength(1);
      expect(isCloudProvider(id)).toBe(true);
      expect(servers.every((each) => isServerOf(id as CloudProvider, each))).toBe(true);
      const rest = resources.filter((each) => !isServerResource(each) && !isLeftoverResource(each));
      expect(rest.map(({ type }) => type).filter((type) => !HOLDS_DATA.includes(type))).toEqual([]);
    },
  );

  it("is never a server, a volume, a snapshot or a bucket, of any provider", () => {
    for (const type of [
      ...["hcloud_volume", "hcloud_volume_attachment", "hcloud_snapshot", "digitalocean_volume"],
      ...["digitalocean_droplet_snapshot", "vultr_block_storage", "ionoscloud_volume"],
      ...["scaleway_block_volume", "scaleway_block_snapshot", "upcloud_storage"],
      ...["ovh_cloud_storage_block_volume", "linode_volume", "digitalocean_spaces_bucket"],
      ...["contabo_instance", "hcloud_server", "ionoscloud_datacenter"],
    ]) {
      expect(isLeftoverResource({ address: `module.server.${type}.this`, type }), type).toBe(false);
    }
    const record = { address: "module.server.terraform_data.server", type: "terraform_data" };
    expect(isServerResource(record)).toBe(true);
    expect(isLeftoverResource(record)).toBe(false);
    const firewall = { address: "module.server.terraform_data.firewall", type: "terraform_data" };
    expect(isServerResource(firewall)).toBe(false);
    expect(isLeftoverResource(firewall)).toBe(true);
  });

  it("is of a server given up only as the deletion of a leftover in its own module", () => {
    const change = (
      type: string,
      module = "server_worker1",
      action: "delete" | "update" = "delete",
    ) => leftBy(["worker1"], { action, type, address: `module.${module}.${type}.this` });
    expect(change("hcloud_firewall")).toBe("worker1");
    expect(change("hcloud_server")).toBeUndefined();
    expect(change("hcloud_volume")).toBeUndefined();
    expect(change("hcloud_firewall", "server_worker1", "update")).toBeUndefined();
    expect(change("hcloud_firewall", "server_worker10")).toBeUndefined();
    expect(change("hcloud_firewall", "server")).toBeUndefined();
  });
});
