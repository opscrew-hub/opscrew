/**
 * `opscrew destroy` and a mail server's DNS records (feature 103, FR-10314): the ones OpsCrew
 * wrote are listed with the teardown and go through a plan of their own, approved by its hash with
 * the app's name typed. A record of the user's that OpsCrew changed is left, and said.
 */
import {
  type CloudflareClient,
  type CloudflareDnsRecord,
  OPSCREW_MANAGED_COMMENT,
} from "@opscrew/connector-cloudflare";
import { HostApplyError } from "@opscrew/connector-ssh-host";
import type { ApprovalRecord } from "@opscrew/contracts";
import {
  canonicalJson,
  isUserFacingError,
  listText,
  normalizeHostName,
  OpsCrewError,
  sha256Hex,
  writeFileAtomic,
} from "@opscrew/core";
import type { DeployPlan, MailServer } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  isNewSpf,
  mailDnsPlanFile,
  mailDnsRecords,
  ownSpfParts,
  type ReplacedRecord,
  readReplacedRecords,
  replacedText,
} from "../domain/mail-dns";
import { isSpf, type SpfServer, spfAnswer, spfPartsNaming } from "../domain/mail-spf";
import { sharedCloudflareClient } from "../provision/shared-cloudflare";
import type { ProvisionServices } from "../provision/types";
import { requestApproval } from "../shared/approvals";
import { requireDeployedMailName } from "../shared/mail-server";
import { comparable } from "../shared/managed-dns";
import type { ServerAddress } from "../shared/server-record";
import { COMMAND, SHOWS_PLAN_AGAIN } from "./common";

/** The name mailcow gives the DKIM key OpsCrew has it make. */
const DKIM_SELECTOR = "dkim";

interface MailRemovalPlan {
  action: "mail-dns-removal";
  app: string;
  zoneId: string;
  records: { id: string; type: string; name: string; content: string }[];
}

/** A mail server's records as the teardown treats them. */
export interface MailDnsRemoval {
  /** What goes; none when OpsCrew can't reach the domain's records. */
  removal?: {
    plan: MailRemovalPlan;
    hash: string;
    client: Pick<CloudflareClient, "listDnsRecords" | "deleteRecord">;
  };
  /** The user's records that were there before the mail server's, and how to put them back. */
  before: string[];
  /** Said under "What remains", beside `before`. */
  left: string[];
}

/** What to take out of an SPF record: `parts` by their text, else the mail server in words. */
const partsText = (parts: readonly string[]) =>
  parts.length === 0 ? "this mail server" : listText(parts.map((part) => `\`${part}\``));

/**
 * What a record was before the mail server's took its place, and how to put it back. Of an SPF
 * record only what OpsCrew added is named, never its earlier text: other senders added since would
 * be lost with it.
 */
function putBackText(record: ReplacedRecord, replaced: readonly ReplacedRecord[]): string {
  const { role, name } = record;
  const was = replacedText(record);
  const on = record.at.slice(0, 10);
  if (role === "SPF") {
    return `OpsCrew added the mail server to your SPF record at ${name} on ${on}, and doesn't put it back. Once nothing sends through the mail server, take ${partsText(ownSpfParts(replaced, name))} out of it where the DNS of the domain is, and leave the rest: it names what else sends for the domain.`;
  }
  return `${role === "MX" ? "Mail for the domain went elsewhere" : `The ${role} record was another`} until ${on}: ${was}. OpsCrew doesn't put ${record.was.length > 1 ? "those records" : "that record"} back: ${role === "MX" ? "to have mail arrive there again" : "if you still need it"}, create ${record.was.length > 1 ? "them" : "it"} again where the DNS of the domain is, without a proxy.`;
}

const line = (r: { type: string; name: string; content: string }) =>
  `${r.type} ${r.name} → ${r.content}`;

/**
 * The records at the mail server's names: OpsCrew's own, which go, and the ones that stay. An SPF
 * record the user has extended since stays too: other senders may be in it.
 */
async function readRecords(
  client: Pick<CloudflareClient, "listDnsRecords">,
  zoneId: string,
  mail: MailServer,
  server: SpfServer,
  replaced: readonly ReplacedRecord[],
): Promise<{ ours: MailRemovalPlan["records"]; left: string[] }> {
  const ours: MailRemovalPlan["records"] = [];
  const left: string[] = [];
  const wanted = mailDnsRecords(mail, { selector: DKIM_SELECTOR, value: "" });
  const seen = new Set<string>();
  for (const record of wanted) {
    const found = await client.listDnsRecords(zoneId, { name: record.name, type: record.type });
    for (const there of found as CloudflareDnsRecord[]) {
      if (seen.has(there.id)) continue;
      const content = comparable(there.type, there.content);
      const item = { id: there.id, type: there.type, name: there.name, content };
      const managed = there.comment === OPSCREW_MANAGED_COMMENT;
      if (record.role === "SPF") {
        if (!isSpf(content)) continue;
        seen.add(there.id);
        if (managed && isNewSpf(content)) ours.push(item);
        // What it said before is told with how to put it back.
        else if (replaced.some(({ role }) => role === "SPF")) continue;
        else if (managed) {
          left.push(
            `The DNS record ${line(item)}, which was changed since OpsCrew wrote it: take ${partsText(spfPartsNaming(content, server))} out of it on Cloudflare, or delete it if nothing sends mail for the domain any more.`,
          );
        } else if (spfAnswer(content, server, true) === "yes") {
          left.push(
            `The DNS record ${line(item)}, which OpsCrew didn't make (it may have added the mail server's addresses to it): take ${partsText(spfPartsNaming(content, server))} out of it on Cloudflare if nothing else needs that.`,
          );
        }
        continue;
      }
      const names = record.type !== "TXT" && normalizeHostName(content) === mail.hostname;
      if (managed && (record.type === "TXT" || names)) {
        seen.add(there.id);
        ours.push(item);
      } else if (names) {
        seen.add(there.id);
        left.push(
          `The DNS record ${line(item)}, which OpsCrew didn't make: change it on Cloudflare if nothing else needs it.`,
        );
      }
    }
  }
  return { ours, left };
}

/**
 * The mail server's records the teardown removes, read-only; none for any other app or with the
 * DNS elsewhere. What can't be read is a warning: the rest of the teardown goes on.
 */
export async function planMailDnsRemoval(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "sharedCloudflare">,
  address: ServerAddress | undefined,
): Promise<MailDnsRemoval | undefined> {
  const mail = plan.mailServer;
  if (mail === undefined) return undefined;
  requireDeployedMailName(plan, COMMAND);
  let replaced: ReplacedRecord[] = [];
  try {
    replaced = await readReplacedRecords(deps.paths);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    deps.reporter.warn(error.message);
  }
  const before = replaced.map((record) => putBackText(record, replaced));
  const nothing = before.length > 0 ? { before, left: [] } : undefined;
  if (plan.dns.provider !== "cloudflare") return nothing;
  try {
    const client = sharedCloudflareClient(deps, services);
    const zone = await client.findZone(mail.domain);
    if (!zone) return nothing;
    const { ours, left } = await readRecords(client, zone.id, mail, { ...mail, address }, replaced);
    const removal: MailRemovalPlan = {
      action: "mail-dns-removal",
      app: plan.app.name,
      zoneId: zone.id,
      records: ours,
    };
    const hash = sha256Hex(canonicalJson(removal));
    return { removal: { plan: removal, hash, client }, before, left };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    deps.reporter.warn(
      `OpsCrew could not read the mail domain's DNS records, so it leaves them: ${error.message}`,
    );
    return nothing;
  }
}

/** The records it removes, in words; `undefined` when there is none. */
export function mailDnsRemovalText(planned: MailDnsRemoval | undefined): string | undefined {
  const removal = planned?.removal;
  if (removal === undefined || removal.plan.records.length === 0) return undefined;
  return [
    "The mail domain's DNS records OpsCrew wrote go too:",
    ...removal.plan.records.map((record) => `  - ${line(record)}`),
  ].join("\n");
}

/**
 * Removes them after their own approval with the app's name typed, before the server goes, so no
 * mail is sent to a server that is gone.
 */
export async function removeMailDns(
  deps: PhaseDeps,
  planned: MailDnsRemoval | undefined,
  command: string,
): Promise<ApprovalRecord | undefined> {
  const removal = planned?.removal;
  if (removal === undefined || removal.plan.records.length === 0) return undefined;
  const { plan, hash, client } = removal;
  await writeFileAtomic(mailDnsPlanFile(deps.paths, hash), `${JSON.stringify(plan, null, 2)}\n`);
  const approval = await requestApproval(deps, {
    kind: "iac-apply",
    title: `Delete the mail DNS records of ${plan.app} (${plan.records.length})`,
    details: [
      mailDnsRemovalText(planned) ?? "",
      "Other mail servers stop finding the domain's mail server, and mail to it comes back to its sender.",
      ...(planned?.before ?? []),
      `Mail DNS removal plan hash: ${hash}`,
    ].join("\n"),
    hash,
    guard: { allowDestroy: true, confirmPhrase: plan.app },
    refused: {
      plan: "removal of the mail DNS records",
      unchanged: "Nothing was deleted.",
      again: command,
    },
  });
  await deps.approvals.assertApprovedPlan(hash, { allowDestroy: true });
  const deleted: string[] = [];
  try {
    for (const record of plan.records) {
      const now = await client.listDnsRecords(plan.zoneId, { name: record.name });
      const same = now.find((r) => r.id === record.id);
      if (same === undefined) continue;
      if (comparable(same.type, same.content) !== record.content) {
        throw new OpsCrewError(
          "PLAN_HASH_MISMATCH",
          `The DNS record ${record.type} ${record.name} changed since the plan was shown, so OpsCrew didn't delete it.`,
          { hint: SHOWS_PLAN_AGAIN },
        );
      }
      await client.deleteRecord(plan.zoneId, record.id);
      deleted.push(`${record.type} ${record.name}`);
    }
  } catch (error) {
    if (deleted.length === 0) throw error;
    const gone = `OpsCrew had already deleted ${listText(deleted)}`;
    if (!(error instanceof OpsCrewError)) {
      deps.reporter.warn(`${gone}.`);
      throw error;
    }
    throw new OpsCrewError(error.code, `${error.message} ${gone}, and nothing else.`, {
      hint: `Run \`${command}\` again to delete the rest. To keep the mail server, run \`opscrew provision\`, which writes them again.`,
      cause: error,
    });
  } finally {
    await deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action: "mail dns records deleted",
      phase: "provision",
      target: hash,
      decision: "approved",
      detail: deleted.length > 0 ? deleted.join(", ") : "none",
    });
  }
  deps.reporter.success(`Deleted ${deleted.length} mail DNS records.`);
  return approval;
}

/**
 * A stop after {@link removeMailDns} deleted the records and before the mail server went: it says
 * they are gone, and what writes them again. A host apply's error keeps its own words (the steps it
 * applied), so there it is said beside it.
 */
export function withoutMailDns(deps: Pick<PhaseDeps, "reporter">, error: unknown): unknown {
  const gone =
    "The mail domain's DNS records are deleted already, so other mail servers no longer find this one.";
  const back = "To keep the mail server, run `opscrew provision`, which writes them again.";
  if (!(error instanceof OpsCrewError) || error instanceof HostApplyError) {
    deps.reporter.warn(`${gone} ${back}`);
    return error;
  }
  const message = error.message.replace(
    /\b([Nn])othing (in Cloudflare )?was (deleted|changed)\b/g,
    (_all, n: string, where: string | undefined, what: string) =>
      `${n}othing else ${where ?? ""}was ${what}`,
  );
  return new OpsCrewError(error.code, `${message} ${gone}`, {
    hint: error.hint === undefined ? back : `${error.hint} ${back}`,
    cause: error,
  });
}
