/**
 * Removing the domain records of an app on a managed cloud (AWS, Azure, Google Cloud; issue #86)
 * once `opscrew destroy` has deleted its infrastructure. The records plan (`managed-dns.ts`) wrote
 * them from the infrastructure's outputs: the cloud's validation records and the record that
 * points the domain at the app. Left behind, they point at deleted resources: an address the cloud
 * released (Google Cloud's global IP, an EC2 instance's public DNS name) can be given to another
 * customer, who could then serve their own site at the domain, and a host name target is left
 * dangling.
 *
 * The records are rebuilt from the outputs read before the destroy, exactly as provision built
 * them, and the domain is the one those outputs were made for (their validation records' names,
 * else the domain the last run noted), whatever the plan says now. Only a record in the zone with
 * OpsCrew's comment and the same type, name and content is deleted: OpsCrew's comment is the same
 * for every app, so another deployment's record at the same name (another address) stays, and so
 * do the validation records while any other address record sits at the domain (what it leads to
 * may need the same ones). The deletion plan holds the records' ids, types and names; it is
 * hashed, approved as `cloudflare-apply` with `allowDestroy` and the app's name typed (the name
 * the destroy asks for; `--confirm <app>` in a script), read again after the approval, and nothing
 * is deleted when it changed. Without Cloudflare (the DNS elsewhere, no token, no zone) the
 * records are listed for the user to delete by hand.
 */
import path from "node:path";
import {
  type CloudflareClient,
  cloudflareConnector,
  OPSCREW_MANAGED_COMMENT,
} from "@opscrew/connector-cloudflare";
import type { IacEngine } from "@opscrew/contracts";
import {
  canonicalJson,
  errorMessage,
  listText,
  normalizeHostName,
  OpsCrewError,
  sha256Hex,
} from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { PlanRefusedError } from "./approvals";
import {
  ADDRESS_TYPES,
  appRecord,
  comparable,
  type ManagedDnsRecord,
  validationPairs,
} from "./managed-dns";

/**
 * The infrastructure's outputs, read before a destroy removes them: they name the domain's
 * records, also when the plan no longer has a domain.
 * @throws OpsCrewError (`ENGINE_FAILED`) when they can't be read: the destroy stops before it
 * deletes anything.
 */
export async function outputsBeforeDestroy(
  deps: Pick<PhaseDeps, "paths" | "env" | "redactor">,
  engine: Pick<IacEngine, "output">,
  plan: Pick<DeployPlan, "infra">,
): Promise<Record<string, unknown>> {
  try {
    return await engine.output(path.resolve(deps.paths.root, plan.infra.dir), { env: deps.env });
  } catch (error) {
    throw new OpsCrewError(
      "ENGINE_FAILED",
      deps.redactor.redact(
        `OpsCrew could not read the outputs in ${plan.infra.dir} (${errorMessage(error)}). They name the DNS records that go with the deployment, so OpsCrew stopped before deleting anything. Nothing was changed.`,
      ),
      {
        hint: `Check that OpenTofu or Terraform can read the state in ${plan.infra.dir} (\`tofu output\` there), then run \`opscrew destroy\` again.`,
      },
    );
  }
}

/** The domain's records as provision wrote them, and the domain they were written for. */
export interface WrittenRecords {
  /** From the validation records' names, else the one deployed last, else the plan's domain. */
  domain?: string;
  /** The domain is the plan's: neither the outputs nor a run's note name one. */
  fromPlan?: true;
  records: ManagedDnsRecord[];
}

/**
 * The domain's records as provision wrote them from `outputs`: the `validation` output's records
 * (of `type`; `hideContent` for a verification ID the cloud marks sensitive), and the domain's
 * record at `address` ({@link appRecord}). The domain is a validation record's name without its
 * first label (`_x.`, `_acme-challenge.`, `asuid.`): the plan's domain when one of them names it,
 * else the shortest, so a domain the plan changed or dropped since still names the records the
 * deployment wrote; without them (or only empty ones), the one the last run `noted`, else the
 * plan's (`fromPlan`). No address: no domain record.
 */
export function writtenRecords(
  plan: Pick<DeployPlan, "dns">,
  outputs: Record<string, unknown>,
  input: {
    validation: string;
    type: "CNAME" | "TXT";
    hideContent?: boolean;
    address: unknown;
    /** `www.<domain>` was pointed at the address too, whatever the domain's own record is. */
    www?: boolean;
  },
  noted?: string | null,
): WrittenRecords {
  const pairs = validationPairs(outputs[input.validation]);
  const planned = plan.dns.domain === undefined ? undefined : normalizeHostName(plan.dns.domain);
  const named = pairs
    .map((pair) => normalizeHostName(pair.name).split(".").slice(1).join("."))
    .filter((name) => name !== "");
  const provisioned =
    named.find((name) => name === planned) ??
    [...named].sort((x, y) => x.length - y.length)[0] ??
    noted ??
    undefined;
  const domain = provisioned ?? plan.dns.domain;
  if (domain === undefined) return { records: [] };
  const records: ManagedDnsRecord[] = pairs.map((pair) => ({
    type: input.type,
    name: pair.name,
    content: pair.value,
    purpose: "The cloud checked this record before it issued the certificate or bound the domain.",
    ...(input.hideContent === true ? { hideContent: true } : {}),
  }));
  if (typeof input.address === "string" && input.address !== "") {
    records.push(appRecord(domain, input.address, "Pointed the domain at the app."));
    if (input.www === true) {
      const www = appRecord(`www.${domain}`, input.address, `Pointed www.${domain} at the app.`);
      records.push(www);
    }
  }
  return { domain, ...(provisioned === undefined ? { fromPlan: true as const } : {}), records };
}

/** The plan that deletes OpsCrew's records of this deployment. */
export interface ManagedDnsDeletion {
  action: "delete-managed-dns-records";
  app: string;
  zoneId: string;
  /** Sorted by id. */
  records: { id: string; type: string; name: string }[];
  /** SHA-256 of the canonical JSON of the fields above. */
  planHash: string;
  /** The record each of `records` matched, by index: for the text only, not hashed. */
  found: ManagedDnsRecord[];
}

/** The Cloudflare calls the removal makes. */
export type ManagedDnsRemovalClient = Pick<
  CloudflareClient,
  "findZone" | "listDnsRecords" | "deleteRecord"
>;

/**
 * The deletion plan of the zone's records that match one of `records` by type, name and content
 * and carry OpsCrew's comment, read from Cloudflare now; `undefined` when there is none.
 */
export async function planManagedDnsDeletion(
  client: Pick<ManagedDnsRemovalClient, "listDnsRecords">,
  input: { app: string; zoneId: string; records: readonly ManagedDnsRecord[] },
): Promise<ManagedDnsDeletion | undefined> {
  const matched: { id: string; type: string; name: string; record: ManagedDnsRecord }[] = [];
  for (const record of input.records) {
    const name = normalizeHostName(record.name);
    const wanted = comparable(record.type, record.content);
    for (const there of await client.listDnsRecords(input.zoneId, { name, type: record.type })) {
      if (
        there.comment === OPSCREW_MANAGED_COMMENT &&
        there.type === record.type &&
        normalizeHostName(there.name) === name &&
        comparable(there.type, there.content) === wanted &&
        !matched.some((m) => m.id === there.id)
      ) {
        matched.push({ id: there.id, type: there.type, name: there.name, record });
      }
    }
  }
  if (matched.length === 0) return undefined;
  matched.sort((x, y) => x.id.localeCompare(y.id));
  const body = {
    action: "delete-managed-dns-records" as const,
    app: input.app,
    zoneId: input.zoneId,
    records: matched.map(({ id, type, name }) => ({ id, type, name })),
  };
  return {
    ...body,
    planHash: sha256Hex(canonicalJson(body)),
    found: matched.map((m) => m.record),
  };
}

/**
 * The address records at `domain` that are not among `records` (another deployment's or the user's
 * own), in words: while one is there, what it leads to may need the validation records too.
 */
export async function otherAddresses(
  client: Pick<ManagedDnsRemovalClient, "listDnsRecords">,
  zoneId: string,
  domain: string,
  records: readonly ManagedDnsRecord[],
): Promise<string[]> {
  const name = normalizeHostName(domain);
  const ours = records.filter((record) => normalizeHostName(record.name) === name);
  return (await client.listDnsRecords(zoneId, { name }))
    .filter(
      (there) =>
        ADDRESS_TYPES.has(there.type) &&
        normalizeHostName(there.name) === name &&
        !ours.some(
          (record) =>
            record.type === there.type &&
            comparable(record.type, record.content) === comparable(there.type, there.content),
        ),
    )
    .map((there) => `${there.type} ${name} → ${there.content}`);
}

/** A record in words: type, name and content (unless hidden). */
export function recordText(record: ManagedDnsRecord): string {
  const shown =
    record.type === "CNAME"
      ? normalizeHostName(record.content)
      : record.type === "MX"
        ? `${record.priority ?? 10} ${normalizeHostName(record.content)}`
        : record.content;
  const content = record.hideContent === true ? "" : ` → ${shown}`;
  return `${record.type} ${normalizeHostName(record.name)}${content}`;
}

/** An EC2 instance's public DNS name: it carries the instance's IP, which AWS gives out again. */
const EC2_PUBLIC_DNS = /^ec2-\d+-\d+-\d+-\d+\.(?:[a-z0-9-]+\.)?compute(?:-1)?\.amazonaws\.com$/;

/**
 * Azure names anyone can create again once their resource is deleted: a public IP's DNS label
 * (`<label>.<region>.cloudapp.azure.com`), an App Service's and a Container App's default name.
 */
const AZURE_REUSABLE = /\.(?:cloudapp\.azure\.com|azurewebsites\.net|azurecontainerapps\.io)$/;

/** True when `record` points at an address or name the cloud can give to someone else. */
function pointsAtAddress(record: ManagedDnsRecord): boolean {
  if (record.type === "A" || record.type === "AAAA") return true;
  if (record.type !== "CNAME") return false;
  const target = normalizeHostName(record.content);
  return EC2_PUBLIC_DNS.test(target) || AZURE_REUSABLE.test(target);
}

/**
 * Why records left behind matter: an address or a reusable name can be given to someone else;
 * another host name dangles.
 */
function leftRisk(records: readonly ManagedDnsRecord[], domain: string, provider: string): string {
  return records.some(pointsAtAddress)
    ? `Until they go, ${domain} points at an address ${provider} no longer holds for you and may give to another customer, who could then serve their own site at ${domain}.`
    : `Until they go, they point at ${provider} host names that no longer exist, so ${domain} is left dangling.`;
}

/** The records to delete by hand, as one item each; the root record as the alternative it is. */
function byHandItems(
  domain: string,
  records: readonly ManagedDnsRecord[],
  rootRecord: ManagedDnsRecord | undefined,
): string[] {
  const items = records.map(recordText);
  if (rootRecord !== undefined) {
    items.push(
      `${recordText(rootRecord)}, instead of the record at ${domain} above if ${domain} is the root of its zone`,
    );
  }
  return items;
}

/** Where the records are deleted by hand in Cloudflare, and which ones. */
const DASHBOARD =
  "in the Cloudflare dashboard (DNS → Records), each only if its comment says Managed by OpsCrew";

/** Where the records are deleted by hand when the plan doesn't say Cloudflare. */
const DNS_PROVIDER = "at your DNS provider";

/** Whether a record led the visitors of `domain`, or of its `www.` name, to the app. */
const ledVisitors = (domain: string) => {
  const name = normalizeHostName(domain);
  return (record: Pick<ManagedDnsRecord, "name">) =>
    [name, `www.${name}`].includes(normalizeHostName(record.name));
};

/** Says which validation records stay for what `others`, at `names`, lead to. */
export const keptValidations = (
  names: readonly string[],
  kept: readonly ManagedDnsRecord[],
  others: readonly string[],
): string =>
  `Kept the validation records ${listText(kept.map(recordText))} at Cloudflare: what is at ${listText(names)} now (${listText(others)}) may use the same ones. Delete them ${DASHBOARD} once nothing at ${listText(names)} needs them.`;

/** Who still needs the validation records: anything else that serves the domain. */
function validationNote(domain: string, records: readonly ManagedDnsRecord[]): string {
  const led = ledVisitors(domain);
  return records.some((record) => !led(record))
    ? ` Keep the validation records if another deployment still serves ${domain}.`
    : "";
}

/**
 * Tells the user which records to delete by hand, `where`, and why OpsCrew did not (`reason`):
 * the destroy is done, so a later run finds nothing to delete and can't remove them either.
 * Answers the same records in one line, for what the destroy leaves.
 */
function warnByHand(
  deps: Pick<PhaseDeps, "reporter" | "redactor">,
  input: {
    domain: string;
    provider: string;
    records: readonly ManagedDnsRecord[];
    rootRecord?: ManagedDnsRecord | undefined;
  },
  reason: string,
  where: string,
): string {
  const items = byHandItems(input.domain, input.records, input.rootRecord);
  const all = [...input.records, ...(input.rootRecord === undefined ? [] : [input.rootRecord])];
  const risk = `${leftRisk(all, input.domain, input.provider)}${validationNote(input.domain, input.records)}`;
  deps.reporter.warn(
    deps.redactor.redact(
      [
        `${reason} Delete these records of ${input.domain} ${where}:`,
        ...items.map((item) => `  ${item}`),
        risk,
      ].join("\n"),
    ),
  );
  return deps.redactor.redact(
    `The DNS records of ${input.domain}, to delete ${where}: ${items.join("; ")}. ${risk}`,
  );
}

/** What is still to delete: in words, and the records the risk is told for. */
interface Pending {
  items: string[];
  records: ManagedDnsRecord[];
}

/** The hint of a deletion that didn't happen or stopped part-way: the records left, and why. */
function deleteByHandHint(domain: string, provider: string, pending: Pending): string {
  return `The ${provider} resources are already deleted, so \`opscrew destroy\` won't ask again: delete ${listText(pending.items)} ${DASHBOARD}. ${leftRisk(pending.records, domain, provider)}${validationNote(domain, pending.records)}`;
}

/**
 * What {@link removeManagedDns} did: the deletion it applied, and what stays for the user (`left`,
 * one line): the records to delete by hand when OpsCrew could not reach them, or the validation
 * records it kept for another deployment.
 */
export interface ManagedDnsRemoval {
  deletion?: ManagedDnsDeletion;
  left?: string;
}

/**
 * After a managed destroy's infrastructure apply succeeded: deletes the `records` OpsCrew wrote
 * for `domain` ({@link writtenRecords}, from the outputs read before the destroy), saying so when
 * the plan names another domain or none. A `rootRecord` takes the place of the domain's record
 * when the domain is the root of its zone (a Container App's A record). While any other
 * address record sits at the domain, the validation records stay. The plan
 * ({@link planManagedDnsDeletion}) is approved as `cloudflare-apply` with `allowDestroy` and the
 * app's name typed, read again, then each record goes through `deleteRecord` and the audit log.
 * With the domain's DNS elsewhere, no `CLOUDFLARE_API_TOKEN` or no zone for the domain, the
 * records are listed for the user to delete by hand.
 * @throws PlanRefusedError when the approval is refused; `PLAN_HASH_MISMATCH` when the records
 * changed since the plan was shown; the Cloudflare error, worded, when a call fails. Each lists
 * the records left to delete by hand.
 */
export async function removeManagedDns(
  deps: Pick<
    PhaseDeps,
    "approvals" | "audit" | "reporter" | "redactor" | "env" | "fetch" | "version"
  >,
  input: {
    plan: Pick<DeployPlan, "app" | "dns">;
    provider: string;
    domain?: string | undefined;
    /** The domain is the plan's, not the one deployed last ({@link writtenRecords}). */
    fromPlan?: true;
    records: readonly ManagedDnsRecord[];
    rootRecord?: ManagedDnsRecord;
    /** The place, in words, where the app itself serves the domain again after a move was undone. */
    backAt?: string;
  },
): Promise<ManagedDnsRemoval> {
  const { plan, provider, domain, fromPlan, records, rootRecord, backAt } = input;
  if (domain === undefined || (records.length === 0 && rootRecord === undefined)) return {};
  const app = plan.app.name;
  const planned = plan.dns.domain;
  const changed = planned === undefined || normalizeHostName(planned) !== normalizeHostName(domain);
  if (changed) {
    deps.reporter.warn(
      deps.redactor.redact(
        planned === undefined
          ? `The plan has no domain any more, but this deployment was provisioned for ${domain}: OpsCrew removes the records it wrote there.`
          : `This deployment was provisioned for ${domain}, not the plan's ${planned}: OpsCrew removes the records it wrote at ${domain}.`,
      ),
    );
  }
  const onCloudflare = plan.dns.provider === "cloudflare";
  const left = { domain, provider, records, rootRecord };
  if (!onCloudflare && !changed) {
    return {
      left: warnByHand(
        deps,
        left,
        `${domain}'s DNS is not on Cloudflare, so OpsCrew can't delete the records you created for ${app}.`,
        DNS_PROVIDER,
      ),
    };
  }
  const where = onCloudflare ? DASHBOARD : DNS_PROVIDER;
  const client: ManagedDnsRemovalClient | undefined = cloudflareConnector(deps).client;
  if (client === undefined) {
    return {
      left: warnByHand(
        deps,
        left,
        `CLOUDFLARE_API_TOKEN is not set, so OpsCrew could not delete the DNS records it wrote for ${app}.`,
        where,
      ),
    };
  }
  // What is still to delete when a Cloudflare call fails: every record until the plan says which,
  // the root record as the alternative until the zone tells.
  let pending: Pending = {
    items: byHandItems(domain, records, rootRecord),
    records: [...records, ...(rootRecord === undefined ? [] : [rootRecord])],
  };
  try {
    const zone = await client.findZone(domain);
    if (zone === undefined) {
      return {
        left: warnByHand(
          deps,
          left,
          `Cloudflare: no zone for ${domain} is visible to this token, so OpsCrew could not delete the DNS records it wrote for ${app}.`,
          where,
        ),
      };
    }
    const name = normalizeHostName(domain);
    const atDomain = (record: ManagedDnsRecord) => normalizeHostName(record.name) === name;
    const led = ledVisitors(domain);
    const wanted =
      name === normalizeHostName(zone.name) && rootRecord !== undefined
        ? [...records.filter((record) => !atDomain(record)), rootRecord]
        : [...records];
    pending = { items: wanted.map(recordText), records: wanted };
    /** The deletion read from the zone now, without the validation records another may use. */
    const planNow = async () => {
      const others = await otherAddresses(client, zone.id, domain, wanted);
      const kept = others.length > 0 ? wanted.filter((record) => !led(record)) : [];
      const deletable = wanted.filter((record) => !kept.includes(record));
      const deletion = await planManagedDnsDeletion(client, {
        app,
        zoneId: zone.id,
        records: deletable,
      });
      return { deletion, kept, others };
    };
    const { deletion, kept, others } = await planNow();
    // Only the kept records the zone still holds are told.
    const keptThere =
      kept.length === 0
        ? []
        : ((await planManagedDnsDeletion(client, { app, zoneId: zone.id, records: kept }))?.found ??
          []);
    let keptLine: string | undefined;
    if (keptThere.length > 0) {
      keptLine = deps.redactor.redact(
        backAt === undefined
          ? keptValidations([domain], keptThere, others)
          : `The validation records ${listText(keptThere.map(recordText))} are still at Cloudflare. They proved ${domain} to ${provider}, and the app on ${backAt}, where the domain leads, doesn't need them. Delete them ${DASHBOARD}.`,
      );
      deps.reporter.warn(keptLine);
    }
    const keptOnly = keptLine === undefined ? {} : { left: keptLine };
    if (deletion === undefined) {
      if (keptThere.length === 0) {
        const targets = wanted
          .filter(atDomain)
          .map((record) =>
            record.type === "CNAME" ? normalizeHostName(record.content) : record.content,
          );
        const elsewhere =
          fromPlan === true && targets.length > 0
            ? ` OpsCrew looked at ${domain}, the plan's domain, because nothing here names another: if the deployment was provisioned for another domain, delete its records pointing at ${listText(targets)} there by hand, ${DASHBOARD}.`
            : "";
        deps.reporter.info(
          deps.redactor.redact(
            `None of the DNS records this deployment of ${app} wrote at ${domain} (${listText(wanted.map(recordText))}) is in Cloudflare any more.${elsewhere}`,
          ),
        );
      }
      return keptOnly;
    }
    pending = { items: deletion.found.map(recordText), records: [...deletion.found] };
    const listed = deletion.found.map(recordText);
    const approval = await deps.approvals.request({
      kind: "cloudflare-apply",
      title: `Delete the Cloudflare DNS records of ${app} (${listed.length})`,
      details: deps.redactor.redact(
        [
          `OpsCrew wrote these records for ${app} in ${zone.name}, and they point at the ${provider} resources just deleted:`,
          ...listed.map((line) => `  ${line}`),
          leftRisk(deletion.found, domain, provider),
          "Only these records go; every other record in the zone stays as it is.",
          `Cloudflare records deletion plan hash: ${deletion.planHash}`,
          "Type the app's name to approve.",
        ].join("\n"),
      ),
      planHash: deletion.planHash,
      allowDestroy: true,
      // Typed in a terminal, `--confirm <app>` in a script.
      confirmPhrase: app,
    });
    if (!approval.approved) {
      throw new PlanRefusedError({
        plan: "deletion of the domain's DNS records",
        ...(approval.reason === undefined ? {} : { reason: approval.reason }),
        unchanged: "Nothing in Cloudflare was changed.",
        hint: deps.redactor.redact(deleteByHandHint(domain, provider, pending)),
      });
    }
    await deps.approvals.assertApprovedCloudflarePlan(deletion.planHash, { allowDestroy: true });
    const again = await planNow();
    if (again.deletion?.planHash !== deletion.planHash) {
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        `The DNS records of ${app} at Cloudflare changed since their deletion was shown, so OpsCrew deleted none of them. Nothing in Cloudflare was changed.`,
        { hint: deps.redactor.redact(deleteByHandHint(domain, provider, pending)) },
      );
    }
    const done = new Set<number>();
    for (const [index, record] of deletion.records.entries()) {
      await client.deleteRecord(deletion.zoneId, record.id);
      done.add(index);
      const rest = deletion.found.filter((_, at) => !done.has(at));
      pending = { items: rest.map(recordText), records: rest };
      await deps.audit.append({
        kind: "provider-call",
        actor: "opscrew",
        action: "cloudflare dns record deleted",
        phase: "provision",
        target: deletion.planHash,
        decision: "approved",
        detail: `zone ${deletion.zoneId}: ${record.type} ${record.id}`,
      });
    }
    deps.reporter.success(
      deps.redactor.redact(`Deleted the Cloudflare DNS records of ${app}: ${listText(listed)}.`),
    );
    return { deletion, ...keptOnly };
  } catch (error) {
    if (error instanceof PlanRefusedError) throw error;
    if (error instanceof OpsCrewError && error.code === "PLAN_HASH_MISMATCH") throw error;
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      deps.redactor.redact(
        `Cloudflare: OpsCrew could not delete the DNS records of ${app} (${errorMessage(error)}).`,
      ),
      { hint: deps.redactor.redact(deleteByHandHint(domain, provider, pending)), cause: error },
    );
  }
}
