/**
 * An in-memory OpsCrew Managed DNS for tests (#187): zones and their records, with the API's
 * rules: a replace changes the OpsCrew-managed records of the types it names and those that can't
 * stand beside them (#599), and refuses a record OpsCrew did not create, or of a type it doesn't
 * manage where a CNAME goes (409), and a certificate check that covers another project's name
 * (403); a delete removes
 * OpsCrew-managed records only.
 */
import {
  DnssrvApiError,
  type DnssrvClient,
  type DnssrvRecord,
  type DnssrvRecordSet,
  type DnssrvRecordType,
  type DnssrvZone,
  replacedTypes,
} from "./client";

/** The name whose certificates `hostname` proves; undefined for another name. */
const challenged = (hostname: string): string | undefined =>
  hostname.startsWith("_acme-challenge.") ? hostname.slice("_acme-challenge.".length) : undefined;

/** The API's 403 for a name the token doesn't reach, or a check that covers another project's. */
const notAllowed = (zone: string, said: string) =>
  new DnssrvApiError(
    "PHASE_PRECONDITION",
    `OPSCREW_DNSSRV_TOKEN may not change ${zone} in OpsCrew Managed DNS (${said}). Nothing was changed.`,
    403,
    "hostname_not_allowed",
    { hint: "Create a CLI token.", said },
  );

export class FakeDnssrv implements DnssrvClient {
  readonly zones = new Map<string, DnssrvZone>();
  readonly stored: DnssrvRecord[] = [];
  /** Every write, in order: `PUT <hostname> <types>` or `DELETE <hostname> <types>`. */
  readonly writes: string[] = [];
  private next = 1;
  /** The record types the service takes; `undefined` for an older one, which doesn't say. */
  recordTypes: string[] | undefined = ["A", "AAAA", "CAA", "CNAME", "ALIAS"];
  /** Hostnames another project holds: no read there, and no certificate check that covers them. */
  readonly elsewhere: string[] = [];

  constructor(zones: readonly string[] = ["example.com"]) {
    for (const zone of zones) {
      this.zones.set(zone, { zone, status: "active", nameservers: ["ns1.opscrew.dev"] });
    }
  }

  /** Adds a record as if someone created it, OpsCrew (`managedBy: "opscrew"`) or not. */
  add(fqdn: string, type: string, content: string, managedBy = "opscrew", ttl = 300) {
    const zone = this.zoneOf(fqdn);
    this.stored.push({
      id: `00000000-0000-4000-8000-${String(this.next++).padStart(12, "0")}`,
      name: fqdn === zone ? "@" : fqdn.slice(0, -zone.length - 1),
      fqdn,
      type,
      content,
      ttl,
      managedBy,
    });
  }

  async zone(zone: string): Promise<DnssrvZone> {
    const found = this.zones.get(zone);
    if (found === undefined) {
      throw new DnssrvApiError(
        "PHASE_PRECONDITION",
        `${zone} is not in OpsCrew Managed DNS.`,
        404,
        "zone_not_found",
        { hint: "Add the zone." },
      );
    }
    return this.recordTypes === undefined ? found : { ...found, recordTypes: this.recordTypes };
  }

  async records(zone: string, hostname?: string): Promise<DnssrvRecord[]> {
    await this.zone(zone);
    if (hostname !== undefined && this.elsewhere.includes(challenged(hostname) ?? hostname)) {
      throw notAllowed(zone, `"${hostname}" is bound to another project`);
    }
    return this.stored
      .filter(
        (r) => this.zoneOf(r.fqdn) === zone && (hostname === undefined || r.fqdn === hostname),
      )
      .map((r) => ({ ...r }));
  }

  async replace(zone: string, hostname: string, records: readonly DnssrvRecordSet[]) {
    await this.zone(zone);
    const types = [...new Set(records.map((r) => r.type))];
    this.check(zone, hostname, records, types);
    if (types.includes("CNAME")) {
      if (hostname.startsWith("*.")) throw notAllowed(zone, "A CNAME at a wildcard is refused");
      const name = challenged(hostname);
      const other = this.elsewhere.find((h) => h === name || h.endsWith(`.${name}`));
      if (name !== undefined && other !== undefined) {
        throw notAllowed(
          zone,
          `CNAME record at "${hostname}" affects "${other}", which is not bound to this project`,
        );
      }
    }
    const conflicts: string[] = [...types, ...replacedTypes(types)];
    if (
      this.stored.some(
        (r) =>
          r.fqdn === hostname &&
          (types.includes("CNAME")
            ? r.managedBy !== "opscrew" || !conflicts.includes(r.type)
            : conflicts.includes(r.type) && r.managedBy !== "opscrew"),
      )
    ) {
      throw new DnssrvApiError(
        "PHASE_PRECONDITION",
        "A record at that name is one OpsCrew did not create.",
        409,
        "record_conflict",
        { hint: "Delete it." },
      );
    }
    this.drop(hostname, conflicts);
    for (const record of records)
      this.add(hostname, record.type, record.content, "opscrew", record.ttl);
    this.writes.push(`PUT ${hostname} ${types.join(",")}`);
  }

  async remove(zone: string, hostname: string, types?: readonly DnssrvRecordType[]) {
    await this.zone(zone);
    const which = types ?? (["A", "AAAA", "CNAME", "ALIAS", "CAA"] as const);
    const before = this.stored.length;
    this.drop(hostname, which);
    this.writes.push(`DELETE ${hostname} ${which.join(",")}`);
    return before - this.stored.length;
  }

  /** The API's 400s: types it doesn't take, a CNAME or ALIAS where or as it can't be. */
  private check(
    zone: string,
    hostname: string,
    records: readonly DnssrvRecordSet[],
    types: readonly DnssrvRecordType[],
  ) {
    const refuse = (message: string) =>
      new DnssrvApiError("PROVIDER_ERROR", message, 400, "invalid_record", { hint: "Fix it." });
    for (const type of types) {
      if (!(this.recordTypes ?? ["A", "AAAA", "CAA"]).includes(type)) {
        throw refuse(`${type} is not a type this service takes.`);
      }
    }
    const [name] = types.filter((type) => type === "CNAME" || type === "ALIAS");
    if (name === undefined) return;
    if (records.length !== 1) throw refuse(`A ${name} is the only record of its call.`);
    if ((name === "ALIAS") !== (hostname === zone)) {
      throw refuse("CNAME is for names below the apex, ALIAS for the apex.");
    }
    const target = records[0]?.content ?? "";
    if (target === zone || target.endsWith(`.${zone}`)) {
      throw refuse("The target is inside the same zone.");
    }
  }

  private drop(hostname: string, types: readonly string[]) {
    for (let i = this.stored.length - 1; i >= 0; i--) {
      const r = this.stored[i];
      if (
        r !== undefined &&
        r.fqdn === hostname &&
        types.includes(r.type) &&
        r.managedBy === "opscrew"
      ) {
        this.stored.splice(i, 1);
      }
    }
  }

  private zoneOf(fqdn: string): string {
    const zone = [...this.zones.keys()]
      .filter((z) => fqdn === z || fqdn.endsWith(`.${z}`))
      .sort((a, b) => b.length - a.length)[0];
    if (zone === undefined) throw new Error(`no zone for ${fqdn} in the fake`);
    return zone;
  }
}
