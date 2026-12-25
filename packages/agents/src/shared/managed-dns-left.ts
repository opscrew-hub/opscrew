/**
 * The records an app on a managed cloud (AWS, Azure, Google Cloud) has at a domain that its plan no
 * longer names (#607). The outputs of the last apply, read before this one, say which domain they
 * were made for and where its records lead; right before the new infrastructure plan is applied,
 * exactly those go, through a Cloudflare plan of their own approved by its hash with the app's name
 * typed. A run that stops in between finds the same outputs and goes on.
 */
import { type CloudflareClient, cloudflareConnector } from "@opscrew/connector-cloudflare";
import {
  errorMessage,
  isUserFacingError,
  listText,
  normalizeHostName,
  OpsCrewError,
} from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { servedDomain } from "../dnssrv/edge";
import { requestApproval } from "./approvals";
import { appRecord, type ManagedDnsRecord, validationPairs } from "./managed-dns";
import {
  type ManagedDnsDeletion,
  otherDeployments,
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

/** An address the cloud gave the app, which is no domain of the user's. */
const CLOUD_HOST =
  /\.(?:run\.app|amazonaws\.com|awsapprunner\.com|cloudfront\.net|azurewebsites\.net|azurecontainerapps\.io|cloudapp\.azure\.com)$/;

/** The records of the domain before the plan's. */
export interface EarlierRecords {
  domain: string;
  records: ManagedDnsRecord[];
}

/**
 * The domain the earlier apply's `outputs` were made for when the plan names another or none, with
 * its records as provision wrote them; undefined when there is nothing to leave. The validation
 * records' names say the domain; a cloud that checks none leaves the one deployed last.
 */
export function earlierRecords(
  plan: Pick<DeployPlan, "dns" | "deployment">,
  outputs: Readonly<Record<string, unknown>>,
): EarlierRecords | undefined {
  const planned = plan.dns.domain === undefined ? undefined : normalizeHostName(plan.dns.domain);
  const own = (name: string) =>
    planned !== undefined && (name === planned || name === `www.${planned}`);
  const purpose = "Written for the domain before.";
  const checks = Object.entries(VALIDATIONS).flatMap(([output, type]) =>
    validationPairs(outputs[output]).map(({ name, value }) => ({
      // The name without its first label: `_x.`, `_acme-challenge.`, `asuid.`.
      base: normalizeHostName(name).split(".").slice(1).join("."),
      record: {
        type,
        name,
        content: value,
        purpose,
        ...(type === "TXT" ? { hideContent: true } : {}),
      } satisfies ManagedDnsRecord,
    })),
  );
  const left = checks.filter(({ base }) => base !== "" && !own(base));
  const [named] = left.map(({ base }) => base).sort((x, y) => x.length - y.length);
  const served = servedDomain(plan);
  const domain =
    named ?? (served === undefined || own(served) || CLOUD_HOST.test(served) ? undefined : served);
  if (domain === undefined) return undefined;
  const addresses = ADDRESSES.map((output) => outputs[output]).filter(
    (address): address is string => typeof address === "string" && address !== "",
  );
  const records = [
    ...left.map(({ record }) => record),
    ...[domain, `www.${domain}`]
      .filter((name) => !own(name))
      .flatMap((name) =>
        [...new Set(addresses)].map((address) => appRecord(name, address, purpose)),
      ),
  ];
  return records.length === 0 ? undefined : { domain, records };
}

type LeftClient = Pick<CloudflareClient, "listDnsRecords">;

/**
 * The deletion of `records` read from the zone now. While another deployment's record is at the
 * domain, the validation records stay: it may use the same ones.
 */
async function planNow(
  client: LeftClient,
  input: { app: string; zoneId: string } & EarlierRecords,
): Promise<ManagedDnsDeletion | undefined> {
  const { app, zoneId, domain, records } = input;
  const others = await otherDeployments(client, zoneId, domain, records);
  const names = [domain, `www.${domain}`];
  return planManagedDnsDeletion(client, {
    app,
    zoneId,
    records:
      others.length === 0
        ? records
        : records.filter(({ name }) => names.includes(normalizeHostName(name))),
  });
}

/**
 * Deletes what {@link earlierRecords} finds, before the infrastructure plan is applied; with
 * `planOnly` the deletion is shown with its hash. Where OpsCrew can't reach the domain's zone, the
 * user is told which records to delete and the run goes on.
 * @throws PlanRefusedError when the deletion is refused, `PLAN_HASH_MISMATCH` when the records changed
 * since it was shown: nothing is deleted, and the caller has applied nothing yet.
 */
export async function removeEarlierDns(
  deps: Pick<
    PhaseDeps,
    "approvals" | "audit" | "reporter" | "redactor" | "env" | "fetch" | "version"
  >,
  input: {
    plan: Pick<DeployPlan, "app" | "dns" | "deployment">;
    provider: string;
    /** The outputs of the last apply. */
    outputs: Readonly<Record<string, unknown>>;
    planOnly: boolean;
    command: string;
  },
): Promise<{ applied: boolean; pendingHash?: string }> {
  const { plan, provider, planOnly, command } = input;
  const earlier = earlierRecords(plan, input.outputs);
  if (earlier === undefined) return { applied: false };
  const app = plan.app.name;
  const { domain, records } = earlier;
  const byHand = (why: string) => {
    const where =
      plan.dns.provider === "cloudflare"
        ? "in the Cloudflare dashboard (DNS → Records)"
        : "at your DNS provider";
    deps.reporter.warn(
      deps.redactor.redact(
        [
          `${app} leaves ${domain}, and ${why}. Delete those of these records that are still there ${where}:`,
          ...records.map((record) => `  ${recordText(record)}`),
        ].join("\n"),
      ),
    );
    return { applied: false };
  };
  const { client } = cloudflareConnector(deps);
  if (client === undefined) return byHand("OpsCrew has no access to its DNS records here");
  let zone: Awaited<ReturnType<typeof client.findZone>>;
  let deletion: ManagedDnsDeletion | undefined;
  try {
    zone = await client.findZone(domain);
    if (zone === undefined) return byHand("Cloudflare shows this token no zone for it");
    deletion = await planNow(client, { app, zoneId: zone.id, ...earlier });
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return byHand(
      `OpsCrew couldn't read its DNS records at Cloudflare (${errorMessage(error).replace(/\.$/, "")})`,
    );
  }
  if (deletion === undefined) return { applied: false };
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
    },
  });
  await deps.approvals.assertApprovedCloudflarePlan(planHash, { allowDestroy: true });
  const again = await planNow(client, { app, zoneId, ...earlier });
  if (again?.planHash !== planHash) {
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
