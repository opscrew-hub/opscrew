/**
 * `opscrew snapshot offsite on|off` (US6, FR-2407; T2756): the encrypted copy of each snapshot off
 * the server (`snapshots.offsite`): in a bucket of its own, which provision then plans (approved by
 * its hash, D9), or in the user's own S3-compatible bucket or a folder on the user's own machine
 * over SFTP, which OpsCrew never creates, empties or deletes. The servers or the Portainer stack
 * upload to it. Only the plan changes here.
 */
import { join } from "node:path";
import { BACKUP_STORAGE_PROVIDERS, type IacEngine } from "@opscrew/contracts";
import { formatMoney, listText, OpsCrewError, orText } from "@opscrew/core";
import {
  backupsRootDir,
  offsiteExpires,
  offsiteFolder,
  offsiteFolderName,
  offsitePlace,
  providerStorage,
  STORAGE_NAMES,
} from "@opscrew/iac-templates";
import {
  type BackupsBucketProvider,
  backupsBucketOf,
  type DeployPlan,
  type SnapshotOffsite,
  snapshotOffsiteOf,
} from "@opscrew/plan-schema";
import { BACKUP_STORAGE_CLOUDS, cloudProvider } from "@opscrew/providers";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { storagePrice, storageRegionAt } from "../design/storage";
import { NOTHING_CHANGED } from "../promote/shared";
import {
  backupsCreateFile,
  backupsStateFile,
  OFFSITE_KEY_VARS,
  OFFSITE_SFTP_KEY_VAR,
} from "../provision/storage";
import { planFile } from "../runners/words";
import {
  chooseEngine,
  type EngineFactory,
  HOST_KEY_FINGERPRINT,
  hostKeyFingerprint,
  keyExchangeError,
  scanHostKeys,
  stateContents,
} from "../shared";
import { readValidJson } from "../shared/files";
import { type SnapshotRun, snapshotRun, snapshotTarget } from "./run";
import {
  provisionLine,
  requireSettingsPlace,
  type SnapshotSettingChange,
  withSnapshotSetting,
  writeSnapshotSetting,
} from "./settings";

/**
 * Where the off-server copies go: a bucket OpsCrew plans (`r2`, or a cloud provider), the
 * user's own S3-compatible bucket (`s3`), or a folder on the user's own machine over SFTP (`sftp`).
 */
export type OffsiteProvider = SnapshotOffsite["provider"];

/** `opscrew snapshot offsite on`'s flags. */
export interface OffsiteOnOptions {
  /** `--to`: where the copies go. */
  to: OffsiteProvider;
  /**
   * `--region`: the bucket's region at a cloud provider (default: the app's server's
   * location, where that provider has object storage), or of the user's own bucket (default
   * `us-east-1`). R2 picks its own.
   */
  region?: string;
  /** `--days <n>`: how long each copy is kept (default: the plan's, else 90). */
  days?: number;
  /** `--endpoint <url>`, with `--to s3`: the bucket's S3 address, `https://…`. */
  endpoint?: string;
  /** `--bucket <name>`, with `--to s3`: the user's bucket, which exists. */
  bucket?: string;
  /** `--host <host>`, with `--to sftp`: the machine. */
  host?: string;
  /** `--port <port>`, with `--to sftp`: its SSH port (default 22). */
  port?: number;
  /** `--user <user>`, with `--to sftp`: the account the server logs in as. */
  user?: string;
  /** `--path <folder>`, with `--to sftp`: the account's folder for the copies, absolute. */
  path?: string;
  /**
   * `--host-key SHA256:…`, with `--to sftp`: the machine's host key fingerprint, which confirms the
   * key it presents without a terminal.
   */
  hostKey?: string;
}

/** Each flag of {@link OffsiteOnOptions} besides `--to` and `--days`, as the user types it. */
const FLAG_NAMES = {
  region: "--region",
  endpoint: "--endpoint",
  bucket: "--bucket",
  host: "--host",
  port: "--port",
  user: "--user",
  path: "--path",
  hostKey: "--host-key",
} as const;
type Flag = keyof typeof FLAG_NAMES;

/** The flags each `--to` takes, and the ones it needs. */
const FLAGS_OF: Readonly<Record<"bucket" | "s3" | "sftp", { takes: Flag[]; needs: Flag[] }>> = {
  bucket: { takes: ["region"], needs: [] },
  s3: { takes: ["endpoint", "bucket", "region"], needs: ["endpoint", "bucket"] },
  sftp: { takes: ["host", "port", "user", "path", "hostKey"], needs: ["host", "user", "path"] },
};

/** What the flags `--to s3` and `--to sftp` need are, in words, for the stop that misses them. */
const NEEDED_WORDS = {
  s3: "your bucket's S3 address (https://…) and its name",
  sftp: "the machine, the account the server logs in as, and its folder for the copies",
} as const;

/** True when the copies go to a bucket OpsCrew plans (at R2 or a cloud provider). */
function plannedBucket(to: OffsiteProvider): to is BackupsBucketProvider {
  return to !== "s3" && to !== "sftp";
}

/**
 * Stops before any change on a flag `--to` doesn't take, or one it needs that is missing.
 * @throws OpsCrewError `INVALID_INPUT`.
 */
function checkFlags(run: SnapshotRun, options: OffsiteOnOptions): void {
  const { to } = options;
  const kind = plannedBucket(to) ? "bucket" : to;
  const { takes, needs } = FLAGS_OF[kind];
  const flags = (names: Flag[]) => names.map((name) => FLAG_NAMES[name]);
  const given = (Object.keys(FLAG_NAMES) as Flag[]).filter((name) => options[name] !== undefined);
  // R2 says itself why --region does not apply ({@link regionFor}).
  const extra = given.filter(
    (name) => !takes.includes(name) && !(to === "r2" && name === "region"),
  );
  if (extra.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${listText(flags(extra))} ${extra.length === 1 ? "does" : "do"} not apply to --to ${to}. ${NOTHING_CHANGED}`,
      {
        hint: `Leave ${extra.length === 1 ? "it" : "them"} out: --to ${to} takes ${listText([...flags(takes), "--days"])}.`,
      },
    );
  }
  const missing = needs.filter((name) => options[name] === undefined);
  if (missing.length > 0 && (to === "s3" || to === "sftp")) {
    const example =
      to === "s3"
        ? "--endpoint https://<your provider's S3 address> --bucket <name>"
        : "--host <host> --user <user> --path /<folder>";
    throw new OpsCrewError(
      "INVALID_INPUT",
      `\`opscrew snapshot offsite on --to ${to}\` needs ${listText(flags(needs))}: ${NEEDED_WORDS[to]}. ${listText(flags(missing))} ${missing.length === 1 ? "is" : "are"} missing. ${NOTHING_CHANGED}`,
      { hint: `Run \`opscrew snapshot offsite on --to ${to} ${example}${run.flags}\`.` },
    );
  }
}

/**
 * The off-server copies' bucket of `plan`'s environment, `<app>-<env>-backups`
 * (`offsiteFolderName`, then `-backups`).
 */
export function backupsBucketName(plan: Pick<DeployPlan, "app" | "environment">): string {
  return `${offsiteFolderName(plan)}-backups`;
}

/**
 * The expected monthly cost of the copies' bucket at `provider`, from the price data provision
 * shows: the bucket's own price, which the copies add to only beyond what it includes. The user's
 * own bucket or machine is priced by nobody here: its provider bills it.
 */
export function offsitePriceText(provider: OffsiteProvider): string {
  if (!plannedBucket(provider)) {
    return `OpsCrew prices nothing for it: the copies go to your own ${provider === "s3" ? "bucket" : "machine"}, and its provider bills what they store.`;
  }
  const price = storagePrice(provider, { storageGb: 0, egressGbPerMonth: 0 });
  return `Expected cost: ${formatMoney(price)}/month at ${STORAGE_NAMES[provider]}, plus what the copies store beyond what that includes.${price.note === undefined ? "" : ` ${price.note}`}`;
}

/** The off-server copy in words: `the private bucket shop-staging-backups on Cloudflare R2, each copy kept 90 days`. */
export function offsiteText(plan: Pick<DeployPlan, "snapshots" | "app" | "environment">): string {
  const offsite = snapshotOffsiteOf(plan);
  if (offsite === undefined) return "off";
  return `${offsitePlace(plan, offsite)}, each copy kept ${offsite.days} days`;
}

/**
 * The bucket's region: `region` where the provider has object storage, else
 * the plan's while the provider stays the same, else the app's server's location where `to` has
 * object storage there; none for R2.
 * @throws OpsCrewError `INVALID_INPUT` for `--region` with R2, a region without object
 * storage, and when no region is given or known.
 */
function regionFor(run: SnapshotRun, to: BackupsBucketProvider, region: string | undefined) {
  const { plan, flags } = run;
  const again = `\`opscrew snapshot offsite on --to ${to} --region <region>${flags}\``;
  if (to === "r2") {
    if (region === undefined) return undefined;
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Cloudflare R2 picks the bucket's region itself, so --region does not apply. ${NOTHING_CHANGED}`,
      { hint: `Leave out --region: \`opscrew snapshot offsite on --to r2${flags}\`.` },
    );
  }
  const storage = providerStorage(to);
  const hint = `${storage?.backups?.regionHelp ?? "Choose a region"}: ${again}.`;
  if (region !== undefined && storage?.regions?.includes(region) === false) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${cloudProvider(to).name} has no object storage in ${region}. ${NOTHING_CHANGED}`,
      { hint },
    );
  }
  const { target } = plan;
  const known =
    target.provider === to && "location" in target
      ? storageRegionAt(to, target.location)
      : undefined;
  const current = backupsBucketOf(plan);
  const kept = current?.provider === to ? current.region : undefined;
  const chosen = region ?? kept ?? known;
  if (chosen !== undefined) return chosen;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `OpsCrew needs the bucket's region at ${STORAGE_NAMES[to]}: ${target.provider === to ? `it has no object storage where the app's server is (${"location" in target ? target.location : "here"})` : target.provider === "kubernetes" ? "it can't tell where your cluster is" : "the app's server is elsewhere"}. ${NOTHING_CHANGED}`,
    { hint },
  );
}

/** What to compare an SFTP machine's host key with, in every host key stop. */
const CHECK_ON_MACHINE =
  "Compare it with the fingerprint the machine shows: `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on it, or its provider's panel.";

/**
 * The SFTP machine's host key (`<type> <base64>`), read with `ssh-keyscan` and confirmed: by
 * `--host-key` (its fingerprint), else the key the plan pins for the same host and port, else the
 * user's approval in a terminal, which shows its fingerprint. A key that differs from the one
 * given or pinned stops.
 * @throws OpsCrewError `INVALID_INPUT` for a `--host-key` that is no fingerprint,
 * `COMMAND_FAILED` when the machine does not answer, `PHASE_PRECONDITION` for another key or
 * nobody to confirm it, `APPROVAL_REFUSED`. Nothing is written then.
 */
async function confirmedHostKey(
  run: SnapshotRun,
  input: { host: string; port: number; given?: string; pinned?: string },
): Promise<string> {
  const { deps } = run;
  const { host, port, given } = input;
  const where = `${host} (port ${port})`;
  if (given !== undefined && !HOST_KEY_FINGERPRINT.test(given)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--host-key must be the machine's host key fingerprint as \`ssh-keygen -lf\` prints it: SHA256: and 43 letters, digits, + or /. ${NOTHING_CHANGED}`,
      { hint: CHECK_ON_MACHINE },
    );
  }
  const { keys, keyExchangeFailed } = await scanHostKeys({ host, port, runner: deps.runner });
  const first = keys[0];
  if (first === undefined) {
    if (keyExchangeFailed) throw keyExchangeError(`the machine at ${where}`, NOTHING_CHANGED);
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not reach SSH at ${where}, so it could not read the machine's host key. ${NOTHING_CHANGED}`,
      {
        hint: "Check --host and --port, and that this computer can reach the machine, then try again.",
      },
    );
  }
  const presented = keys.map((key) => `${key.type} ${key.fingerprint}`).join(", ");
  const wanted = given ?? input.pinned;
  const again = `opscrew snapshot offsite on --to sftp --host ${host}${port === 22 ? "" : ` --port ${port}`} --user <user> --path <folder>${run.flags}`;
  if (wanted !== undefined) {
    const chosen = keys.find((key) => key.fingerprint === wanted);
    if (chosen !== undefined) return `${chosen.type} ${chosen.key}`;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      given !== undefined
        ? `The machine at ${where} presented ${presented}, not the fingerprint you gave (${given}). ${NOTHING_CHANGED}`
        : `The host key of the machine at ${where} changed since you confirmed it (confirmed: ${input.pinned}; now: ${presented}). ${NOTHING_CHANGED}`,
      {
        hint: `${CHECK_ON_MACHINE} If its key really changed, run \`${again} --host-key <the new fingerprint>\`. Otherwise someone may be intercepting the connection.`,
      },
    );
  }
  if (!deps.interactive) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The machine's host key must be confirmed before OpsCrew trusts it: ${where} presents ${first.type} ${first.fingerprint}. ${NOTHING_CHANGED}`,
      {
        hint: `${CHECK_ON_MACHINE} If it matches, run \`${again} --host-key ${first.fingerprint}\`, or run the command in a terminal to confirm it there.`,
      },
    );
  }
  // The title is audited: it names no address (the details, shown only in the terminal, do).
  const decision = await deps.approvals.request({
    kind: "remote-exec",
    title: "Trust the SSH host key of the machine for the off-server copies",
    details: [
      `The off-server copies go to the machine at ${where}. It presents this host key:`,
      `  ${first.type} ${first.fingerprint}`,
      ...(keys.length > 1
        ? [
            "Other keys it offers:",
            ...keys.slice(1).map((key) => `  ${key.type} ${key.fingerprint}`),
          ]
        : []),
      CHECK_ON_MACHINE,
      "Approve only if the fingerprints match. The plan then pins the key, and the copies go only to a machine that presents it.",
    ].join("\n"),
  });
  if (!decision.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `You did not confirm the machine's host key, so OpsCrew changed nothing.`,
      { hint: `${CHECK_ON_MACHINE} Then run the command again and confirm it.` },
    );
  }
  return `${first.type} ${first.key}`;
}

/** `value` without a trailing slash, unless it is all there is. */
function trimSlash(value: string): string {
  return value.length > 1 ? value.replace(/\/+$/, "") : value;
}

/**
 * `snapshots.offsite` for the user's own S3-compatible bucket (`--to s3`): its https:// endpoint,
 * its name and region.
 * @throws OpsCrewError `INVALID_INPUT` for an endpoint that is not https://.
 */
function ownBucket(options: OffsiteOnOptions) {
  const endpoint = trimSlash(options.endpoint?.trim() ?? "");
  if (!/^https:\/\//i.test(endpoint)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--endpoint must be an https:// address: the server sends the bucket's key there, never over plain http. ${NOTHING_CHANGED}`,
      {
        hint: "Give your provider's https:// S3 endpoint, such as https://s3.eu-central-1.wasabisys.com.",
      },
    );
  }
  const region = options.region?.trim();
  return {
    provider: "s3" as const,
    endpoint,
    bucket: options.bucket?.trim() ?? "",
    ...(region === undefined ? {} : { region }),
  };
}

/** A host key that stands in while the other fields are checked, before any connection. */
const UNCONFIRMED_KEY = "ssh-ed25519 AAAA";

/**
 * `snapshots.offsite` for a folder on the user's own machine over SFTP (`--to sftp`): its host,
 * port, user and absolute folder, checked by the plan schema before OpsCrew connects there (a
 * host is never read as `ssh-keyscan`'s option), then its host key, confirmed
 * ({@link confirmedHostKey}).
 * @throws OpsCrewError `INVALID_INPUT` for a relative folder or a value the schema refuses, and as
 * {@link confirmedHostKey}.
 */
async function ownMachine(run: SnapshotRun, options: OffsiteOnOptions, days: number) {
  const path = trimSlash(options.path?.trim() ?? "");
  if (!path.startsWith("/")) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--path must be an absolute folder on the machine, such as /backups or /home/<user>/backups: a relative one would depend on where the account starts. ${NOTHING_CHANGED}`,
      { hint: "Give the folder from the machine's root, starting with /." },
    );
  }
  const host = options.host?.trim() ?? "";
  const machine = {
    provider: "sftp" as const,
    host,
    ...(options.port === undefined ? {} : { port: options.port }),
    user: options.user?.trim() ?? "",
    path,
    days,
  };
  withSnapshotSetting(
    run.plan,
    "offsite",
    { ...machine, hostKey: UNCONFIRMED_KEY },
    `copy the snapshots ${away(run)}`,
  );
  const port = options.port ?? 22;
  const current = snapshotOffsiteOf(run.plan);
  const pinned =
    current?.provider === "sftp" && current.host === host && current.port === port
      ? hostKeyFingerprint(current.hostKey.split(" ")[1] ?? "")
      : undefined;
  const hostKey = await confirmedHostKey(run, {
    host,
    port,
    ...(options.hostKey === undefined ? {} : { given: options.hostKey.trim() }),
    ...(pinned === undefined ? {} : { pinned }),
  });
  return { ...machine, hostKey };
}

/** How the copies are named: what leaves a cluster never was on a server of the app's. */
const away = (run: SnapshotRun): string =>
  snapshotTarget(run) === "cluster" ? "out of the cluster" : "off the server";

/** What `opscrew provision` does next for the copies at `to`, after "Run `opscrew provision` to". */
function provisionDoes(run: SnapshotRun, to: OffsiteProvider, user: string | undefined): string {
  const cluster = snapshotTarget(run) === "cluster";
  // A cluster has no machine to try the login on: the first snapshot is what shows it.
  const puts = cluster ? "into your cluster's namespace" : "on the server";
  const checks = cluster
    ? `; then \`opscrew snapshot${run.flags}\` takes the first one, which shows that the cluster can write there`
    : " and check that it can write there";
  if (plannedBucket(to)) {
    return "create the bucket after you approve its plan; it asks for the bucket's access key, which you create";
  }
  return to === "s3"
    ? `put the bucket's key ${puts}${checks}; it asks for the key, which you create (in a script: ${OFFSITE_KEY_VARS.accessKeyId} and ${OFFSITE_KEY_VARS.secretAccessKey})`
    : `put the private key the file in ${OFFSITE_SFTP_KEY_VAR} holds ${puts}${checks}; first add its public half to ~/.ssh/authorized_keys of ${user} on the machine`;
}

/**
 * `opscrew snapshot offsite on` (FR-2407, T2756): `snapshots.offsite` in the plan of the
 * environment `deps` belong to, written through the plan-writing path, with how long each copy is
 * kept (`--days`, the plan's, or 90):
 * - `--to r2|hetzner|digitalocean`: the bucket `<app>-<env>-backups` OpsCrew plans (or the one the
 *   plan names) and its region ({@link regionFor});
 * - `--to s3`: the user's own bucket, at its https:// endpoint ({@link ownBucket});
 * - `--to sftp`: a folder on the user's own machine, its host key confirmed ({@link ownMachine}).
 * The lines say what changed, the expected monthly cost or that OpsCrew prices nothing
 * ({@link offsitePriceText}), where the copies made so far stay when the place changes, and to run
 * provision.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a site, a preview environment, this computer or an
 * environment without data, for R2 without a domain on Cloudflare, and for another bucket while
 * OpsCrew's exists or while it can't tell which that is; `INVALID_INPUT` for a flag `--to` doesn't
 * take or needs, a region refused and a value the plan schema refuses; as {@link confirmedHostKey}. Nothing is written then.
 */
export async function snapshotOffsiteOn(
  deps: PhaseDeps,
  options: OffsiteOnOptions,
  services: { engine?: EngineFactory } = {},
): Promise<SnapshotSettingChange> {
  const run = await snapshotRun(deps, {}, "snapshots");
  const { plan, flags } = run;
  const what = `copy the snapshots ${away(run)}`;
  requireSettingsPlace(run, "offsite", what);
  checkFlags(run, options);
  const { to } = options;
  if (to === "r2" && (plan.dns.provider !== "cloudflare" || plan.dns.domain === undefined)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cloudflare R2 needs the app's domain on Cloudflare, which gives OpsCrew the account to create the bucket in, and ${run.environment} has none. ${NOTHING_CHANGED}`,
      {
        hint: `Give the app a domain on Cloudflare (\`opscrew dns --domain <hostname>${flags}\`), or keep the copies at ${orText(BACKUP_STORAGE_CLOUDS.map(({ name }) => name))} (\`opscrew snapshot offsite on --to ${BACKUP_STORAGE_CLOUDS[0]?.id} --region <region>${flags}\`).`,
      },
    );
  }
  const current = snapshotOffsiteOf(plan);
  const days = options.days ?? current?.days ?? 90;
  let value: NonNullable<NonNullable<DeployPlan["snapshots"]>["offsite"]>;
  if (to === "s3") {
    value = { ...ownBucket(options), days };
  } else if (to === "sftp") {
    value = await ownMachine(run, options, days);
  } else {
    const region = regionFor(run, to, options.region);
    const bucket = backupsBucketOf(plan)?.bucket ?? backupsBucketName(plan);
    await requireSameBucket(
      run,
      { provider: to, bucket, ...(region === undefined ? {} : { region }) },
      () => chooseEngine(deps, plan.infra.engine, services.engine),
    );
    value = { provider: to, bucket, ...(region === undefined ? {} : { region }), days };
  }
  const after = withSnapshotSetting(plan, "offsite", value, what);
  const copy = snapshotOffsiteOf(after) as SnapshotOffsite;
  const before = current === undefined ? undefined : offsitePlace(plan, current);
  const place = offsitePlace(after, copy);
  return writeSnapshotSetting(
    run,
    after,
    [
      `The copy of ${run.environment}'s snapshots ${away(run)} (snapshots.offsite in ${planFile(plan)}): ${offsiteText(plan)} → ${offsiteText(after)}.`,
      ...(copy.provider === "sftp"
        ? [
            `The machine's host key, which you confirmed: ${copy.hostKey.split(" ")[0]} ${hostKeyFingerprint(copy.hostKey.split(" ")[1] ?? "")}; the copies go only to a machine that presents it.`,
          ]
        : []),
      ...(snapshotTarget(run) === "cluster"
        ? [
            "Each snapshot is encrypted to the recovery copy's age key in the cluster before it goes there, so only that key opens the copies. No snapshot stays in the cluster, and nothing is taken on its own: `opscrew snapshot schedule on` does that.",
          ]
        : [
            "Each snapshot taken by hand or on the schedule is encrypted to the recovery copy's age key before it leaves the machine that holds the data, so only that key opens the copies.",
          ]),
      offsitePriceText(to),
      ...(before !== undefined && before !== place
        ? [
            `The copies made so far stay in ${before}: OpsCrew never deletes them, and \`opscrew restore --from offsite\` reads only ${place} from now on.`,
          ]
        : []),
      provisionLine(run, provisionDoes(run, to, copy.provider === "sftp" ? copy.user : undefined)),
    ],
    `The copy of ${run.environment}'s snapshots ${away(run)} is already ${offsiteText(plan)}.`,
  );
}

/** Where to delete a bucket by hand at `provider`. */
function consoleOf(provider: BackupsBucketProvider): string {
  return provider === "r2"
    ? "Cloudflare's dashboard (R2 Object Storage)"
    : (cloudProvider(provider).texts.destroy.storageConsole ?? "its provider's console");
}

/** A backups bucket as the plan or {@link madeBucket} names it. */
interface KnownBucket {
  bucket: string;
  /** `s3` when only its state or its region names it, at some cloud provider (all through S3). */
  provider: BackupsBucketProvider | "s3";
  /** Absent for R2, and where the state does not say. */
  region?: string;
}

const MarkerSchema = z.object({
  provider: z.enum(["r2", ...BACKUP_STORAGE_PROVIDERS]),
  bucket: z.string(),
  region: z.string(),
});

const StateSchema = z.object({
  resources: z.array(
    z.object({
      type: z.string(),
      instances: z.array(
        z.object({ attributes: z.object({ bucket: z.string(), name: z.string() }).partial() }),
      ),
    }),
  ),
});

/**
 * The backups bucket of `run`'s environment that exists or is being created: the plan's
 * `snapshots.offsite` when OpsCrew plans it (`backupsBucketOf`), else the one OpsCrew made before
 * `snapshot offsite off` ({@link madeBucket}); undefined without one.
 * @throws OpsCrewError `PHASE_PRECONDITION` when it can't be told which bucket that is: another one
 * could then leave it behind, billed, with nobody knowing of it.
 */
async function existingBucket(
  run: SnapshotRun,
  engine: () => Promise<IacEngine>,
): Promise<KnownBucket | undefined> {
  const { deps, plan, environment, flags } = run;
  const current = backupsBucketOf(plan);
  if (current !== undefined) {
    const { provider, bucket, region } = current;
    return { provider, bucket, ...(provider === "r2" ? {} : { region }) };
  }
  const made = await madeBucket(deps, plan, engine);
  if (made === undefined) return undefined;
  const records = `${backupsStateFile(deps.paths)}, and ${backupsCreateFile(deps.paths)} if it exists`;
  const again = `run \`opscrew snapshot offsite on${flags}\` again`;
  const gone = `If you have deleted that bucket, delete OpsCrew's record of it (${records}), then ${again}.`;
  if (made.seen === "unreadable") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew has a record of a bucket it made for the copies of ${environment}'s snapshots and can't read it, so it can't tell whether another bucket would leave that one behind. ${NOTHING_CHANGED}`,
      {
        hint: `OpsCrew reads it with OpenTofu and the state passphrase in ${deps.paths.files.statePassphrase}: install OpenTofu, or copy that file from the computer that ran \`opscrew provision\`, then ${again}. ${gone}`,
      },
    );
  }
  if (made.provider === undefined) {
    const file = `${backupsRootDir(plan)}/terraform.tfvars.json`;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew made a bucket for the copies of ${environment}'s snapshots, and the file that names it (${file}) isn't here, so it can't tell whether another bucket would leave that one behind. ${NOTHING_CHANGED}`,
      { hint: `Check out the branch with ${file}, then ${again}. ${gone}` },
    );
  }
  const { bucket, provider, region } = made;
  // R2 has no region: what its record holds is only the setting's default.
  return { bucket, provider, ...(region === undefined || provider === "r2" ? {} : { region }) };
}

/** The bucket a state that isn't encrypted names. */
function bucketIn(state: z.infer<typeof StateSchema>): KnownBucket | undefined {
  for (const resource of state.resources) {
    if (resource.type !== "cloudflare_r2_bucket" && resource.type !== "aws_s3_bucket") continue;
    const attributes = resource.instances[0]?.attributes;
    const bucket = attributes?.bucket ?? attributes?.name;
    if (bucket === undefined) continue;
    return { bucket, provider: resource.type === "cloudflare_r2_bucket" ? "r2" : "s3" };
  }
  return undefined;
}

/**
 * Stops before any change when a backups bucket exists ({@link existingBucket}) and `wanted` is
 * another provider, region or bucket: OpsCrew never moves the copies' bucket.
 * @throws OpsCrewError `PHASE_PRECONDITION` with how to start on another bucket.
 */
async function requireSameBucket(
  run: SnapshotRun,
  wanted: KnownBucket,
  engine: () => Promise<IacEngine>,
): Promise<void> {
  const known = await existingBucket(run, engine);
  if (known === undefined) return;
  const differs =
    known.bucket !== wanted.bucket ||
    (known.provider === "s3" ? wanted.provider === "r2" : known.provider !== wanted.provider) ||
    (known.region !== undefined && wanted.region !== undefined && known.region !== wanted.region);
  if (!differs) return;
  const { provider, region } = known;
  const where =
    provider === "s3"
      ? ""
      : ` on ${STORAGE_NAMES[provider]}${region === undefined ? "" : ` (${region})`}`;
  const records = `${backupsStateFile(run.deps.paths)}, and ${backupsCreateFile(run.deps.paths)} if it exists`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The copies of ${run.environment}'s snapshots are in the bucket ${known.bucket}${where}, and OpsCrew does not move that bucket or its copies. ${NOTHING_CHANGED}`,
    {
      hint: `To keep them in another bucket: first delete the bucket ${known.bucket} in ${provider === "s3" ? "its provider's console" : consoleOf(provider)}, then delete OpsCrew's record of it (${records}), then run \`opscrew snapshot offsite on${run.flags}\` again.`,
    },
  );
}

/**
 * What stays after the copies are turned off, in a sentence: the bucket or folder and the copies
 * in it (D9: OpsCrew never deletes them), when they expire, and how to delete them.
 */
function copiesStayText(plan: Pick<DeployPlan, "app" | "environment">, offsite: SnapshotOffsite) {
  switch (offsite.provider) {
    case "s3":
      return `Your bucket ${offsite.bucket} and the copies in it stay: OpsCrew never deletes them, and with no more uploads nothing deletes the old ones. To delete them, delete the folder ${offsiteFolderName(plan)}/ in the bucket with your provider's console.`;
    case "sftp":
      return `The folder ${offsiteFolder(plan, offsite)} on ${offsite.host} and the copies in it stay: OpsCrew never deletes them, and with no more uploads nothing deletes the old ones. To delete them, delete that folder on the machine.`;
    default:
      // Without a lifecycle rule, the servers delete the old copies after each upload.
      return `The bucket ${offsite.bucket} and the copies in it stay: OpsCrew never deletes them${!offsiteExpires(offsite.provider) ? ", and with no more uploads nothing deletes the old ones" : `, and ${STORAGE_NAMES[offsite.provider]} expires each copy after ${offsite.days} days`}. To delete them sooner, empty and delete the bucket in ${consoleOf(offsite.provider)}.`;
  }
}

/** What the `backups` root's variables say of its bucket. */
const BucketValuesSchema = z.object({
  bucket: z.string(),
  region: z.string().optional(),
  days: z.number().optional(),
  cloudflare_account_id: z.string().optional(),
});

/** What is known of the bucket OpsCrew made for the off-server copies. */
interface MadeBucket {
  bucket: string;
  /** As {@link KnownBucket}'s; undefined when nothing here names the bucket, which is a guess then. */
  provider?: BackupsBucketProvider | "s3";
  /** Absent for R2, and where it isn't known. */
  region?: string;
  days?: number;
  /**
   * `state`: its state holds it. `unreadable`: the engine can't read the state. `started`: provision
   * set out to make it and stopped, so it may not be there.
   */
  seen: "state" | "unreadable" | "started";
}

/**
 * The provider whose bucket has the region `region`, where only an old values file names the bucket:
 * the one whose short list of regions has it, else the only one without such a list, else unknown
 * (`s3`).
 */
function providerOfRegion(region: string): BackupsBucketProvider | "s3" {
  const listed = BACKUP_STORAGE_CLOUDS.filter((c) => c.objectStorage?.regions?.includes(region));
  const open = BACKUP_STORAGE_CLOUDS.filter((c) => c.objectStorage?.regions === undefined);
  const [found, ...others] = listed.length > 0 ? listed : open;
  return found !== undefined && others.length === 0 ? (found.id as BackupsBucketProvider) : "s3";
}

/**
 * The bucket OpsCrew made for the copies of `plan`'s environment, by its state: also after
 * `snapshot offsite off`, and after the copies went to the user's own storage. An encrypted state
 * says only that there is one (`engine` lists it), so the plan, the bucket's infrastructure code or
 * its marker name it; a state the engine can't read counts as one that holds it. The engine starts
 * only for a state that is there and isn't plain.
 */
async function madeBucket(
  deps: PhaseDeps,
  plan: DeployPlan,
  engine: () => Promise<IacEngine>,
): Promise<MadeBucket | undefined> {
  const file = backupsStateFile(deps.paths);
  const state = await readValidJson(file, StateSchema);
  const named = state === undefined ? undefined : bucketIn(state);
  const holds =
    state === undefined
      ? await stateContents(deps, file, engine)
      : named === undefined
        ? "nothing"
        : "resources";
  const marker = await readValidJson(backupsCreateFile(deps.paths), MarkerSchema);
  if (holds === "nothing") return marker && { ...marker, seen: "started" };
  const values = await readValidJson(
    join(deps.paths.root, backupsRootDir(plan), "terraform.tfvars.json"),
    BucketValuesSchema,
  );
  const coded: Omit<MadeBucket, "seen"> | undefined = values && {
    bucket: values.bucket,
    ...(values.cloudflare_account_id !== undefined
      ? { provider: "r2" }
      : values.region === undefined
        ? {}
        : {
            provider: providerOfRegion(values.region),
            region: values.region,
          }),
    ...(values.days === undefined ? {} : { days: values.days }),
  };
  const found = [backupsBucketOf(plan), marker, coded].find(
    (one) => one !== undefined && (named === undefined || one.bucket === named.bucket),
  );
  return {
    ...(found ?? named ?? { bucket: backupsBucketName(plan) }),
    seen: holds === "unknown" ? "unreadable" : "state",
  };
}

/**
 * What a teardown of `plan`'s environment leaves of the copies off the server (D9: OpsCrew never
 * deletes them), each with where it is and how to delete it: the bucket OpsCrew made for them, and
 * the user's own bucket or folder. Whether that holds a copy isn't known here.
 */
export async function offsiteCopiesLeft(
  deps: PhaseDeps,
  plan: DeployPlan,
  engine: () => Promise<IacEngine> = () => chooseEngine(deps, plan.infra.engine),
): Promise<string[]> {
  const left: string[] = [];
  const made = await madeBucket(deps, plan, engine);
  if (made !== undefined) {
    const { bucket, region, days, seen } = made;
    const provider = made.provider === "s3" ? undefined : made.provider;
    const at =
      provider === undefined
        ? ""
        : ` on ${STORAGE_NAMES[provider]}${provider === "r2" || region === undefined ? "" : ` (${region})`}`;
    const until =
      provider === undefined
        ? ""
        : !offsiteExpires(provider)
          ? ", and with no more uploads nothing deletes the old ones"
          : days === undefined
            ? ""
            : `, and ${STORAGE_NAMES[provider]} expires each copy after ${days} days`;
    left.push(
      seen === "started"
        ? `The bucket ${bucket}${at}, if it is there: provision stopped while it made it for the off-server copies of the app's snapshots, and OpsCrew never deletes it. Its provider may bill it until it is gone: delete the bucket in ${provider === undefined ? "its provider's console" : consoleOf(provider)}.`
        : `The bucket ${bucket}${at} with the off-server copies of the app's snapshots: OpsCrew never deletes them${until}. Its provider may bill the bucket until it is gone: once you no longer need the copies, empty it and delete the bucket in ${provider === undefined ? "its provider's console" : consoleOf(provider)}.`,
    );
  }
  const offsite = snapshotOffsiteOf(plan);
  if (offsite?.provider === "s3" || offsite?.provider === "sftp") {
    left.push(
      `Any off-server copies of the snapshots in ${offsitePlace(plan, offsite)}: OpsCrew never deletes them, and with no more uploads nothing deletes the old ones. To delete them, ${
        offsite.provider === "s3"
          ? `delete the folder ${offsiteFolderName(plan)}/ in the bucket with your provider's console`
          : "delete that folder on the machine"
      }.`,
    );
  }
  return left;
}

/**
 * `opscrew snapshot offsite off`: `snapshots.offsite` removed from the plan, so no new copy is
 * uploaded. The bucket or folder and its copies stay (D9: OpsCrew never deletes them); the lines
 * say so, when they expire and how to delete them, and to run provision.
 */
export async function snapshotOffsiteOff(deps: PhaseDeps): Promise<SnapshotSettingChange> {
  const run = await snapshotRun(deps, {}, "snapshots");
  const { plan } = run;
  const offsite = snapshotOffsiteOf(plan);
  const after = withSnapshotSetting(plan, "offsite", undefined, "stop copying the snapshots");
  const lines =
    offsite === undefined
      ? []
      : [
          `The copy of ${run.environment}'s snapshots ${away(run)} (snapshots.offsite in ${planFile(plan)}): ${offsiteText(plan)} → off.`,
          copiesStayText(plan, offsite),
          provisionLine(run, "stop the uploads"),
        ];
  return writeSnapshotSetting(
    run,
    after,
    lines,
    `The copy of ${run.environment}'s snapshots ${away(run)} is already off.`,
  );
}
