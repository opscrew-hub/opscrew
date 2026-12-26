/**
 * The records an app on a managed cloud (AWS, Azure, Google Cloud) has at a domain that its plan no
 * longer names (#607). The outputs of the last apply, read before this one, say which domain they
 * were made for and where its records lead; right before the new infrastructure plan is applied,
 * exactly those go, through a Cloudflare plan of their own approved by its hash with the app's name
 * typed. A run that stops in between finds the same outputs and goes on. A cloud's own server has no
 * output that names the domain, so each run notes it on this computer, where the outputs are.
 */
import { join } from "node:path";
import {
  type CloudflareClient,
  cloudflareConnector,
  OPSCREW_MANAGED_COMMENT,
} from "@opscrew/connector-cloudflare";
import {
  ensureStateDir,
  errorMessage,
  isUserFacingError,
  listText,
  normalizeHostName,
  OpsCrewError,
  type ProjectPaths,
  readTextIfExists,
  writeFileAtomic,
} from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { requestApproval } from "./approvals";
import {
  ADDRESS_TYPES,
  appRecord,
  blocked,
  type ManagedDnsRecord,
  planManagedDns,
  validationPairs,
} from "./managed-dns";
import {
  keptValidations,
  type ManagedDnsDeletion,
  otherAddresses,
  planManagedDnsDeletion,
  recordText,
} from "./managed-dns-removal";

/** The outputs that list the records a cloud checks for a domain, and their type. */
const VALIDATIONS = {
  acm_validation_records: "CNAME",
  acme_validation_records: "CNAME",
  asuid_validation_records: "TXT",
} as const;

/** The outputs that say where a domain's record leads, whatever the app ran on then. */
const ADDRESSES = ["app_endpoint", "alb_ip", "static_ip", "app_fqdn"] as const;

/** The domain the last run deployed the app at; null when its plan had none. */
const NoteSchema = z.object({ domain: z.string().nullable() });

/** `.opscrew/managed-domain.json`. */
const noteFile = (paths: Pick<ProjectPaths, "stateDir">): string =>
  join(paths.stateDir, "managed-domain.json");

/** The noted domain: null for none, undefined when no run noted it. */
export async function notedDomain(
  paths: Pick<ProjectPaths, "stateDir">,
): Promise<string | null | undefined> {
  try {
    const text = await readTextIfExists(noteFile(paths));
    return text === undefined ? undefined : NoteSchema.safeParse(JSON.parse(text)).data?.domain;
  } catch {
    return undefined;
  }
}

/**
 * Notes the plan's domain: once its infrastructure is applied and right before its records are
 * written, so that a run cut off while it writes them has noted it too.
 */
export async function noteManagedDomain(
  paths: ProjectPaths,
  plan: Pick<DeployPlan, "dns">,
): Promise<void> {
  await ensureStateDir(paths);
  const { domain } = plan.dns;
  const note = { domain: domain === undefined ? null : normalizeHostName(domain) };
  await writeFileAtomic(noteFile(paths), `${JSON.stringify(note)}\n`);
}

/** What the outputs of the last apply give as the app's address. */
const addressesOf = (outputs: Readonly<Record<string, unknown>>): string[] => [
  ...new Set(
    ADDRESSES.map((output) => outputs[output]).filter(
      (address): address is string => typeof address === "string" && address !== "",
    ),
  ),
];

/** The records of the domain before the plan's. */
export interface EarlierRecords {
  domain: string;
  records: ManagedDnsRecord[];
}

/** The validation records of an apply, each with the name the cloud checks it for. */
const validationsOf = (outputs: Readonly<Record<string, unknown>>) =>
  Object.entries(VALIDATIONS).flatMap(([output, type]) =>
    validationPairs(outputs[output]).map(({ name, value }) => ({
      // The name without its first label: `_x.`, `_acme-challenge.`, `asuid.`.
      base: baseOf(name),
      record: {
        type,
        name,
        content: value,
        purpose: "Written for the domain before.",
        ...(type === "TXT" ? { hideContent: true } : {}),
      } satisfies ManagedDnsRecord,
    })),
  );

const baseOf = (name: string): string => normalizeHostName(name).split(".").slice(1).join(".");

/**
 * The domain the earlier apply's `outputs` were made for when the plan names another or none, with
 * its records as provision wrote them; undefined when there is nothing to leave. The validation
 * records' names say the domain; a cloud that checks none leaves the `noted` one. `www.` of the
 * plan's domain is another name unless the plan serves both, or the earlier apply did.
 */
export function earlierRecords(
  plan: Pick<DeployPlan, "dns">,
  outputs: Readonly<Record<string, unknown>>,
  noted?: string | null,
): EarlierRecords | undefined {
  const planned = plan.dns.domain === undefined ? undefined : normalizeHostName(plan.dns.domain);
  const checks = validationsOf(outputs).filter(({ base }) => base !== "");
  const both = plan.dns.www || checks.some(({ base }) => base === planned);
  const own = (name: string) =>
    planned !== undefined && (name === planned || (both && name === `www.${planned}`));
  const left = checks.filter(({ base }) => !own(base));
  const [named] = left.map(({ base }) => base).sort((x, y) => x.length - y.length);
  const last = checks.length > 0 || !noted || own(noted) ? undefined : noted;
  const domain = named ?? last;
  if (domain === undefined) return undefined;
  const purpose = "Written for the domain before.";
  const addresses = addressesOf(outputs);
  const records = [
    ...left.map(({ record }) => record),
    ...[domain, `www.${domain}`]
      .filter((name) => !own(name))
      .flatMap((name) => addresses.map((address) => appRecord(name, address, purpose))),
  ];
  return records.length === 0 ? undefined : { domain, records };
}

type LeftClient = Pick<CloudflareClient, "listDnsRecords">;

/** What goes from the zone, and what is said of the validation records that stay. */
interface Leaving {
  deletion: ManagedDnsDeletion | undefined;
  kept: string[];
}

/**
 * The deletion of `records` read from the zone now. While another address record is at a name, or at
 * the domain, the name's validation records stay: what it leads to may use the same ones.
 */
async function planNow(
  client: LeftClient,
  input: { app: string; zoneId: string } & EarlierRecords,
): Promise<Leaving> {
  const { app, zoneId, domain, records } = input;
  const names = [domain, `www.${domain}`];
  const isAddress = ({ name }: ManagedDnsRecord) => names.includes(normalizeHostName(name));
  const others = new Map<string, string[]>();
  for (const name of new Set([domain, ...records.map(({ name }) => baseOf(name))])) {
    if (names.includes(name)) others.set(name, await otherAddresses(client, zoneId, name, records));
  }
  const atDomain = others.get(domain) ?? [];
  const inUse = (record: ManagedDnsRecord) =>
    !isAddress(record) && atDomain.length + (others.get(baseOf(record.name)) ?? []).length > 0;
  const kept = records.filter(inUse);
  const there =
    kept.length === 0
      ? undefined
      : await planManagedDnsDeletion(client, { app, zoneId, records: kept });
  return {
    deletion: await planManagedDnsDeletion(client, {
      app,
      zoneId,
      records: records.filter((record) => !inUse(record)),
    }),
    kept:
      there === undefined
        ? []
        : [
            keptValidations(
              [...others].filter(([, found]) => found.length > 0).map(([name]) => name),
              there.found,
              [...others.values()].flat(),
            ),
          ],
  };
}

/**
 * Stops while something at the plan's domain is in the way of the app's `records` there: they
 * couldn't be written, after those at the domain before were gone. Without `records` (the last
 * apply gave no address of the kind this one uses), any address record that isn't OpsCrew's is.
 */
async function requireFreeName(
  client: Pick<CloudflareClient, "findZone" | "listDnsRecords">,
  plan: Pick<DeployPlan, "app" | "dns">,
  records: readonly ManagedDnsRecord[],
  command: string,
): Promise<void> {
  const { domain, provider } = plan.dns;
  if (domain === undefined || provider !== "cloudflare") return;
  const zone = await client.findZone(domain);
  if (zone === undefined) return;
  if (records.length > 0) {
    await planManagedDns(client, { app: plan.app.name, zoneId: zone.id, records, command });
    return;
  }
  const name = normalizeHostName(domain);
  const others = (await client.listDnsRecords(zone.id, { name })).filter(
    ({ type, comment }) => ADDRESS_TYPES.has(type) && comment !== OPSCREW_MANAGED_COMMENT,
  );
  if (others.length > 0) throw blocked(plan.app.name, command, others);
}

/**
 * Says which records to look for when neither the outputs nor a note name the domain before: an
 * older OpsCrew's last run. Cloud Run's own address never had a record.
 */
function sayUnknown(
  deps: Pick<PhaseDeps, "reporter" | "redactor">,
  app: string,
  outputs: Readonly<Record<string, unknown>>,
): void {
  if (validationsOf(outputs).length > 0) return;
  const records = addressesOf(outputs)
    .map((address) => appRecord("", address, ""))
    .filter(({ content }) => !content.endsWith(".run.app"));
  if (records.length === 0) return;
  deps.reporter.info(
    deps.redactor.redact(
      `OpsCrew doesn't know which domain ${app} was last deployed at. If its domain changed since then, look at the domain before for ${listText(records.map(({ type, content }) => `${type === "CNAME" ? "a" : "an"} ${type} record that leads to ${content}`))}, and delete it by hand.`,
    ),
  );
}

/**
 * Deletes what {@link earlierRecords} finds, before the infrastructure plan is applied; with
 * `planOnly` the deletion is shown with its hash. Where OpsCrew can't reach the domain's zone, the
 * user is told which records to delete and the run goes on.
 * @throws PlanRefusedError when the deletion is refused, `PLAN_HASH_MISMATCH` when the records changed
 * since it was shown, `PHASE_PRECONDITION` when a record at the plan's domain is in the way of the app's:
 * nothing is deleted, and the caller has applied nothing yet.
 */
export async function removeEarlierDns(
  deps: Pick<
    PhaseDeps,
    "approvals" | "audit" | "reporter" | "redactor" | "env" | "fetch" | "version" | "paths"
  >,
  input: {
    plan: Pick<DeployPlan, "app" | "dns">;
    provider: string;
    /** The outputs of the last apply. */
    outputs: Readonly<Record<string, unknown>>;
    /** The app's records at the plan's domain, as this run would write them from `outputs`. */
    records: readonly ManagedDnsRecord[];
    planOnly: boolean;
    /**
     * A move to a cloud runs this one (feature 104). It can still go back, so nothing goes: the user is
     * told which records to delete once it has ended, since the next apply's outputs won't name them.
     */
    moving?: boolean;
    command: string;
  },
): Promise<{ applied: boolean; pendingHash?: string }> {
  const { plan, provider, planOnly, command, outputs, moving = false } = input;
  const noted = await notedDomain(deps.paths);
  const earlier = earlierRecords(plan, outputs, noted);
  if (earlier === undefined) {
    if (noted === undefined && !planOnly && !moving) sayUnknown(deps, plan.app.name, outputs);
    return { applied: false };
  }
  const app = plan.app.name;
  const { domain, records } = earlier;
  const where =
    plan.dns.provider === "cloudflare"
      ? "in the Cloudflare dashboard (DNS → Records)"
      : "at your DNS provider";
  const byHand = (what: string) => {
    deps.reporter.warn(
      deps.redactor.redact(
        [
          `${app} leaves ${domain}${what} those of these records that are still there ${where}:`,
          ...records.map((record) => `  ${recordText(record)}`),
        ].join("\n"),
      ),
    );
    return { applied: false };
  };
  if (moving) {
    if (planOnly) return { applied: false };
    return byHand(
      " during its move, so its records there stay for now. Once the move has ended, delete",
    );
  }
  const unreached = (why: string) => byHand(`, and ${why}. Delete`);
  const { client } = cloudflareConnector(deps);
  if (client === undefined) return unreached("OpsCrew has no access to its DNS records here");
  let zone: Awaited<ReturnType<typeof client.findZone>>;
  let leaving: Leaving;
  try {
    zone = await client.findZone(domain);
    if (zone === undefined) return unreached("Cloudflare shows this token no zone for it");
    leaving = await planNow(client, { app, zoneId: zone.id, ...earlier });
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return unreached(
      `OpsCrew couldn't read its DNS records at Cloudflare (${errorMessage(error).replace(/\.$/, "")})`,
    );
  }
  const { deletion, kept } = leaving;
  for (const text of kept) deps.reporter.warn(deps.redactor.redact(text));
  if (deletion === undefined) return { applied: false };
  await requireFreeName(client, plan, input.records, command);
  const listed = deletion.found.map(recordText);
  const details = deps.redactor.redact(
    [
      `${app} leaves ${domain}. These records in ${zone.name} lead to its deployment on ${provider}:`,
      ...listed.map((line) => `  ${line}`),
      `They go before the infrastructure plan is applied, and nobody reaches ${app} at ${domain} from then on.`,
      "Only these records go; every other record in the zone stays as it is.",
      `Cloudflare records deletion plan hash: ${deletion.planHash}`,
    ].join("\n"),
  );
  if (planOnly) {
    deps.reporter.info(details);
    return { applied: false, pendingHash: deletion.planHash };
  }
  const { planHash, zoneId } = deletion;
  const unchanged = `Nothing was changed at ${provider} or Cloudflare.`;
  await requestApproval(deps, {
    kind: "cloudflare-apply",
    title: `Delete the Cloudflare DNS records of ${app} at ${domain} (${listed.length})`,
    details: `${details}\nType the app's name to approve.`,
    hash: planHash,
    // Typed in a terminal, `--confirm <app>` in a script.
    guard: { allowDestroy: true, confirmPhrase: app },
    refused: {
      plan: `deletion of the DNS records at ${domain}`,
      unchanged,
      again: command,
      confirm: app,
    },
  });
  await deps.approvals.assertApprovedCloudflarePlan(planHash, { allowDestroy: true });
  const again = await planNow(client, { app, zoneId, ...earlier });
  if (again.deletion?.planHash !== planHash) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `The DNS records of ${app} at ${domain} changed at Cloudflare since their deletion was shown, so OpsCrew deleted none of them. ${unchanged}`,
      { hint: `Run \`${command}\` again to see what is there now.` },
    );
  }
  for (const { id, type } of deletion.records) {
    await client.deleteRecord(zoneId, id);
    await deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action: "cloudflare dns record deleted",
      phase: "provision",
      target: planHash,
      decision: "approved",
      detail: `zone ${zoneId}: ${type} ${id}`,
    });
  }
  deps.reporter.success(
    deps.redactor.redact(
      `Deleted the Cloudflare DNS records of ${app} at ${domain}: ${listText(listed)}.`,
    ),
  );
  return { applied: true };
}
