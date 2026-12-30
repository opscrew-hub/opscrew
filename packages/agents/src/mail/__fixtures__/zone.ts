/** A Cloudflare zone in memory for the mail DNS tests, with what was written to it. Tests only. */
import type {
  CloudflareClient,
  CloudflareDnsRecord,
  CloudflareZoneRecordInput,
} from "@opscrew/connector-cloudflare";

export type StartRecord = Omit<CloudflareDnsRecord, "id" | "ttl">;

export function mailZone(name: string, records: StartRecord[] = [], status = "active") {
  let next = 1;
  const all: CloudflareDnsRecord[] = records.map((r) => ({ id: `r${next++}`, ttl: 1, ...r }));
  const writes: string[] = [];
  const client = {
    findZone: async (host: string) =>
      host === name || host.endsWith(`.${name}`) ? { id: "z1", name, status } : undefined,
    listDnsRecords: async (_zone: string, filter: { name?: string } = {}) =>
      all.filter((r) => filter.name === undefined || r.name === filter.name).map((r) => ({ ...r })),
    createZoneRecords: async (_zone: string, posts: readonly CloudflareZoneRecordInput[]) =>
      posts.map((post) => {
        const id = `r${next++}`;
        writes.push(`create ${post.type} ${post.name}`);
        all.push({ content: "", ...post, id } as CloudflareDnsRecord);
        return id;
      }),
    updateRecord: async (_zone: string, id: string, fields: Partial<CloudflareDnsRecord>) => {
      writes.push(`update ${id}`);
      const found = all.find((r) => r.id === id);
      if (found === undefined) throw new Error(`no record ${id}`);
      Object.assign(found, fields);
      return found;
    },
    deleteRecord: async (_zone: string, id: string) => {
      writes.push(`delete ${id}`);
      all.splice(
        all.findIndex((r) => r.id === id),
        1,
      );
    },
  };
  return { all, writes, client: client as unknown as CloudflareClient };
}
