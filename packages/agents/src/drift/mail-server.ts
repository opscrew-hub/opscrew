/**
 * How a mail server differs from what OpsCrew set up (feature 103, FR-10313), read-only. mailcow is
 * updated with its own updater, so a newer release than the pinned one is no difference.
 */
import { MAILCOW_DIR, type MailcowFacts, mailcowSnapshotsStep } from "@opscrew/connector-ssh-host";
import { errorText, isUserFacingError, listText } from "@opscrew/core";
import { MAILCOW } from "@opscrew/iac-templates";
import { type DeployPlan, type MailServer, snapshotOffsiteOf } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { mailDnsRecords, planMailDns, readReplacedRecords } from "../domain/mail-dns";
import { sharedCloudflareClient } from "../provision/shared-cloudflare";
import { serverAddress } from "../shared/server-address";
import {
  mailSnapshotsOf,
  newerMailcow,
  readDeployedMailcow,
  unfinishedRestoreText,
  unwellContainers,
} from "../status/mailcow";
import type { ComponentStatusOptions } from "../status/run";
import { AREA_TITLES, type HostDifference } from "./host";

/** What differs in mailcow itself. */
export function mailcowDifferences(facts: MailcowFacts): HostDifference[] {
  const out: HostDifference[] = [];
  const add = (
    area: "mailcow-install" | "mailcow-admin" | "mailcow-open",
    detail: string,
    restored = true,
  ) => out.push({ area, title: AREA_TITLES[area], detail, restoredByProvision: restored });
  if (!facts.installed) {
    add("mailcow-install", "mailcow is not installed.");
    return out;
  }
  if (facts.restoring !== undefined) {
    out.push({
      area: "mailcow-restore",
      title: AREA_TITLES["mailcow-restore"],
      detail: unfinishedRestoreText(facts.restoring, ""),
      restoredByProvision: false,
    });
    return out;
  }
  if (!facts.running) {
    add("mailcow-install", "mailcow is stopped.");
  } else {
    const { down } = unwellContainers(facts);
    if (down.length > 0) {
      add(
        "mailcow-install",
        `Not running well: ${listText(down)}. Read their logs in ${MAILCOW_DIR} on the server (\`docker compose logs --tail 100 <name>\`).`,
        false,
      );
    }
  }
  if (facts.version !== undefined && newerMailcow(MAILCOW.tag, facts.version) === true) {
    add(
      "mailcow-install",
      `mailcow is ${facts.version}, older than ${MAILCOW.tag}, which this version of OpsCrew installs. Update it with mailcow's own updater (\`cd ${MAILCOW_DIR} && ./update.sh\`, as root), after a copy of the mail.`,
      false,
    );
  }
  if (facts.running && facts.published !== "refused") {
    add(
      "mailcow-admin",
      facts.published === "accepted"
        ? "mailcow accepts its published admin password."
        : "mailcow did not say clearly whether it refuses its published admin password.",
    );
  }
  if (facts.running && facts.ports !== "open") {
    add(
      "mailcow-open",
      facts.ports === "mixed"
        ? "Only some of its ports are open to the internet."
        : "Its ports answer only on the server itself.",
    );
  }
  return out;
}

/** The snapshots' scripts, schedule and off-server copy on the server, against the plan's. */
export function mailSnapshotDifferences(
  plan: DeployPlan,
  mail: MailServer,
  facts: MailcowFacts,
): HostDifference[] {
  if (!facts.installed || facts.restoring !== undefined) return [];
  const add = (detail: string): HostDifference => ({
    area: "mailcow-snapshots",
    title: AREA_TITLES["mailcow-snapshots"],
    detail,
    restoredByProvision: true,
  });
  const { snapshots } = facts;
  const wanted = snapshotOffsiteOf(plan) !== undefined;
  const copies = snapshots !== undefined && snapshots.offsite !== "none";
  if (wanted && !copies) return [add("The server has no key for the off-server copy.")];
  // Which key it is can't be told here: it is on the computer that ran provision.
  const there = snapshots === undefined ? {} : { snapshots: { ...snapshots, offsite: "none" } };
  const step = mailcowSnapshotsStep(mailSnapshotsOf(plan, mail), wanted ? there : facts);
  return step.state === "change"
    ? [add("The snapshots' scripts, schedule or off-server copy are not the plan's.")]
    : [];
}

/** mailcow, and the mail domain's records on Cloudflare; what can't be read is a note. */
export async function mailServerDrift(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ComponentStatusOptions["services"],
  notes: string[],
): Promise<HostDifference[]> {
  const mail = plan.mailServer;
  if (mail === undefined) return [];
  const out: HostDifference[] = [];
  let facts: MailcowFacts | undefined;
  try {
    facts = await readDeployedMailcow(deps, plan, mail, services);
    out.push(...mailcowDifferences(facts), ...mailSnapshotDifferences(plan, mail, facts));
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    notes.push(`OpsCrew could not compare mailcow on the server. ${errorText(error)}`);
  }
  if (plan.dns.provider !== "cloudflare") return out;
  try {
    const client = sharedCloudflareClient(deps, services ?? {});
    const zone = await client.findZone(mail.domain);
    if (!zone) return out;
    const address = await serverAddress(deps, plan).catch(() => undefined);
    const plans = await planMailDns(client, {
      app: plan.app.name,
      zoneId: zone.id,
      zoneName: zone.name,
      mail,
      address,
      records: mailDnsRecords(mail, facts?.dkim),
      replaced: await readReplacedRecords(deps.paths),
    });
    for (const change of [plans.main, ...plans.existing].flatMap((p) => p?.changes ?? [])) {
      // Without the server's address it can't be told whether the record names it.
      if (change.role === "SPF" && change.edits === true && address === undefined) continue;
      out.push({
        area: "server",
        title: "The mail domain's DNS records",
        detail:
          change.current.length === 0
            ? `The ${change.role} record at ${change.name} is missing.`
            : `The ${change.role} record at ${change.name} is not the mail server's.`,
        restoredByProvision: true,
      });
    }
    notes.push(...plans.notes);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    notes.push(`OpsCrew could not compare the mail domain's DNS records. ${errorText(error)}`);
  }
  return out;
}
