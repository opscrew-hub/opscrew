/**
 * The names a server's address updater kept before the app got another domain, left home or was
 * destroyed (#607): the server's own config says which name its updater keeps, so it is noted before
 * the host plan that changes it, and the records it kept go afterwards, through their own approved
 * plan (`records.ts`). The note stays on this computer until they are gone.
 */
import { join } from "node:path";
import { cloudflareConnector } from "@opscrew/connector-cloudflare";
import type { HostFacts } from "@opscrew/connector-ssh-host";
import {
  ensureStateDir,
  isUserFacingError,
  type ProjectPaths,
  readTextIfExists,
  writeFileAtomic,
} from "@opscrew/core";
import { homeMode } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { hintOf, reasonOf } from "../shared/errors";
import {
  deleteUpdaterRecords,
  planRecordDeletion,
  type UpdaterRecordsClient,
  type UpdaterRecordsRequest,
  updaterRecordPrints,
} from "./records";

const LeftNameSchema = z.object({
  zoneId: z.string(),
  name: z.string(),
  /**
   * The records as the updater left them, each a hash without the address: one that changed since
   * then may be another app's. None when they couldn't be read.
   */
  records: z.array(z.string()).optional(),
});

/** A name the app's updater kept, whose records are still to delete. */
export type LeftName = z.infer<typeof LeftNameSchema>;

const FileSchema = z.object({ names: z.array(LeftNameSchema) });

/** `.opscrew/updater-names.json`: no address and no token. */
const namesFile = (paths: Pick<ProjectPaths, "stateDir">): string =>
  join(paths.stateDir, "updater-names.json");

async function readNames(paths: Pick<ProjectPaths, "stateDir">): Promise<LeftName[]> {
  try {
    const text = await readTextIfExists(namesFile(paths));
    return text === undefined ? [] : (FileSchema.safeParse(JSON.parse(text)).data?.names ?? []);
  } catch {
    return [];
  }
}

async function writeNames(paths: ProjectPaths, names: readonly LeftName[]): Promise<void> {
  await ensureStateDir(paths);
  await writeFileAtomic(namesFile(paths), `${JSON.stringify({ names }, null, 2)}\n`);
}

/** The name the app's updater keeps on the server now, as its config there says. */
function keptOnServer(facts: Pick<HostFacts, "dnsUpdaters">, app: string): LeftName | undefined {
  const config = facts.dnsUpdaters?.find((item) => item.app === app)?.config;
  return config ? { zoneId: config.zoneId, name: config.name } : undefined;
}

/**
 * The name the server's updater keeps now and stops keeping with `plan`: the app gets another
 * domain, or leaves home with its DNS on Cloudflare. At the same domain with its DNS elsewhere, the
 * records stay as they are: they are the user's from then on.
 */
export function updaterNameLeaving(
  facts: Pick<HostFacts, "dnsUpdaters">,
  plan: DeployPlan,
): LeftName | undefined {
  const kept = keptOnServer(facts, plan.app.name);
  if (kept === undefined) return undefined;
  const { domain, provider } = plan.dns;
  return kept.name === domain && (homeMode(plan) || provider !== "cloudflare") ? undefined : kept;
}

/**
 * Notes `left` with its records as they are now: before the host plan that stops the updater from
 * keeping them, and again right after it.
 */
export async function noteLeftName(deps: PhaseDeps, left: LeftName): Promise<void> {
  const client = cloudflareConnector(deps).client;
  const records =
    client === undefined
      ? undefined
      : await updaterRecordPrints(client, left).catch(() => undefined);
  const names = await readNames(deps.paths);
  const before = names.find(({ name }) => name === left.name);
  const seen = records ?? before?.records;
  await writeNames(deps.paths, [
    ...names.filter(({ name }) => name !== left.name),
    { zoneId: left.zoneId, name: left.name, ...(seen === undefined ? {} : { records: seen }) },
  ]);
}

/**
 * Before and after a teardown: with a name to note besides the plan's own, every name the updater
 * kept is noted, since a later run finds no updater on the server that says it.
 */
export async function noteNamesOfTeardown(
  deps: PhaseDeps,
  facts: Pick<HostFacts, "dnsUpdaters">,
  plan: DeployPlan,
): Promise<void> {
  const kept = keptOnServer(facts, plan.app.name);
  if (kept === undefined) return;
  const same =
    homeMode(plan) && plan.dns.provider === "cloudflare" && kept.name === plan.dns.domain;
  if (same && (await readNames(deps.paths)).length === 0) return;
  await noteLeftName(deps, kept);
}

async function forget(paths: ProjectPaths, name: string): Promise<void> {
  const names = await readNames(paths);
  if (names.some((left) => left.name === name)) {
    await writeNames(
      paths,
      names.filter((left) => left.name !== name),
    );
  }
}

/**
 * The noted names whose records are still to delete. One that the app's updater keeps again
 * (`current`) or that another app's updater on the server keeps by now is forgotten.
 */
export async function leftNames(
  deps: Pick<PhaseDeps, "paths">,
  input: { facts?: Pick<HostFacts, "dnsUpdaters">; app: string; current?: string | undefined },
): Promise<LeftName[]> {
  const others = (input.facts?.dnsUpdaters ?? [])
    .filter(({ app }) => app !== input.app)
    .map(({ config }) => config?.name);
  const names = await readNames(deps.paths);
  const left = names.filter(({ name }) => name !== input.current && !others.includes(name));
  if (left.length < names.length) await writeNames(deps.paths, left);
  return left;
}

/** Where to delete a name's records by hand. */
const byHand = (name: string): string =>
  `delete the A and AAAA records of ${name} in the Cloudflare dashboard (DNS → Records)`;

/** Said once of a name whose records OpsCrew can't tell apart from another app's. */
function leaveAlone(deps: PhaseDeps, name: string, why: string): void {
  deps.reporter.warn(
    `The address updater of this app kept the DNS records of ${name}. ${why}, so OpsCrew left them. If nothing uses ${name} any more, ${byHand(name)}.`,
  );
}

/**
 * Deletes the records of `left` that are as the updater left them, through their own approved plan
 * (`deleteUpdaterRecords`, whose errors it passes on), then forgets the name.
 */
export async function deleteLeftName(
  deps: PhaseDeps,
  client: UpdaterRecordsClient | undefined,
  left: LeftName,
  request: Pick<UpdaterRecordsRequest, "app" | "command" | "phase">,
): Promise<void> {
  const { zoneId, name, records } = left;
  if (client === undefined || records === undefined) {
    leaveAlone(deps, name, "OpsCrew couldn't read them at Cloudflare");
  } else {
    const target = { app: request.app, zoneId, name };
    const deleted = await deleteUpdaterRecords(deps, client, {
      ...request,
      ...target,
      known: records,
    });
    if (deleted === undefined && (await planRecordDeletion(client, target)) !== undefined) {
      leaveAlone(deps, name, "They changed since then");
    }
  }
  await forget(deps.paths, name);
}

/**
 * The end of a host plan at home: the records of the names before go, each through its own plan. A
 * refusal or a failure is said and leaves the name noted, so the next run asks again; the app is set
 * up either way.
 */
export async function deleteLeftNames(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    facts: Pick<HostFacts, "dnsUpdaters">;
    command: string;
    phase: UpdaterRecordsRequest["phase"];
  },
): Promise<void> {
  const { plan, facts, command, phase } = input;
  const app = plan.app.name;
  for (const left of await leftNames(deps, { facts, app, current: currentName(plan) })) {
    try {
      const client = cloudflareConnector(deps).client;
      await deleteLeftName(deps, client, left, { app, command, phase });
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      const hint = hintOf(error).trim();
      deps.reporter.warn(
        deps.redactor.redact(
          `The address updater's records of ${left.name} are still at Cloudflare and lead to your home. ${reasonOf(error)}${hint === "" ? "" : ` ${hint}`} Or ${byHand(left.name)}.`,
        ),
      );
    }
  }
}

const currentName = (plan: DeployPlan): string | undefined =>
  homeMode(plan) && plan.dns.provider === "cloudflare" ? plan.dns.domain : undefined;

/** With `--plan-only`: each deletion that follows the host plan, said with its hash; the hashes. */
export async function previewLeftNames(
  deps: PhaseDeps,
  input: { plan: DeployPlan; facts: Pick<HostFacts, "dnsUpdaters"> },
): Promise<{ planHash: string; records: string }[]> {
  const { plan, facts } = input;
  const client = cloudflareConnector(deps).client;
  if (client === undefined) return [];
  const app = plan.app.name;
  const now = updaterNameLeaving(facts, plan);
  const noted = await leftNames(deps, { facts, app, current: currentName(plan) });
  const names: LeftName[] = [
    ...(now === undefined ? [] : [now]),
    ...noted.filter(({ name, records }) => name !== now?.name && records !== undefined),
  ];
  const found: { planHash: string; records: string }[] = [];
  for (const { zoneId, name, records } of names) {
    const target = { app, zoneId, name, ...(records === undefined ? {} : { known: records }) };
    const deletion = await planRecordDeletion(client, target).catch((error: unknown) => {
      if (!isUserFacingError(error)) throw error;
      deps.reporter.warn(
        `OpsCrew couldn't read the address updater's records of ${name} at Cloudflare, so their deletion isn't shown here. ${reasonOf(error)}`,
      );
      return undefined;
    });
    if (deletion === undefined) continue;
    found.push({
      planHash: deletion.planHash,
      records: deletion.records.map((record) => `${record.type} ${record.name}`).join(", "),
    });
  }
  return found;
}
