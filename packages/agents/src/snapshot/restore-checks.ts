/**
 * What `opscrew restore` decides before anything changes, the same on servers, this computer and
 * the user's Portainer (024 plan.md 6., FR-2404): which parts go back, the version check, the
 * stop-only services' images, and the destroy-grade approval bound to the snapshot's hash.
 */
import {
  canonicalJson,
  listText,
  OpsCrewError,
  restoreHoldText,
  sha256Hex,
  type UnfinishedService,
} from "@opscrew/core";
import { canClose, type SnapshotPart, serviceSpec } from "@opscrew/iac-templates";
import { APP_SERVER, isKubernetesTarget } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import { isOwnSwarmPlan } from "../own/swarm";
import { NOTHING_CHANGED } from "../promote/shared";
import { REBUILD_COMMAND } from "../replica/commands";
import { APPROVAL_SECONDS } from "../rollback/database";
import { shortDigest } from "../rollback/versions";
import { serverWords } from "../shared";
import type { ColdPostgres } from "./cold-postgres";
import { notCopiedText } from "./folders";
import { type Relogin, reloginLines } from "./generations";
import { type NativeGame, nativeGameLines } from "./native-game";
import { offsiteNoun, type RestoreServices } from "./restore-offsite";
import { type SnapshotRun, unseenDeployLines } from "./run";
import { type About, KIND_WORDS, restorableNames } from "./store";

/** `opscrew restore`'s options. */
export interface RestoreSnapshotOptions {
  /** `--only <service>`: the one service put back; every one the snapshot holds by default. */
  only?: string;
  /**
   * `--allow-other-version`: restores the data alone of a snapshot taken while another version
   * ran, or one that records no version or no service's image.
   */
  allowOtherVersion?: boolean;
  /** `--files`, at a cloud: the app's files go back to the snapshot's time too, after the database. */
  files?: boolean;
  /** `--from offsite`: the copy in the off-server bucket, downloaded and decrypted here. */
  from?: "offsite";
  /** The recovery copy's age key, or its key file's text, for `--from offsite`. */
  identity?: string;
  /**
   * Called once a restore at a cloud is approved: `signal` then stops it, and what it says tells how
   * the app is; `release` ends that.
   */
  stop?: () => { readonly signal: AbortSignal; readonly release: () => void };
  services?: RestoreServices;
}

/** A snapshot `opscrew restore` put back. */
export interface RestoredSnapshot {
  id: string;
  /** Where it was restored, in words. */
  where: string;
  /** The services put back, each with its server (absent on this computer and in Portainer). */
  services: { name: string; server?: string }[];
  /** The snapshot each machine took of its data just before, by server (`app` for one machine). */
  saved: Record<string, string>;
  /** When a cloud's was taken: its id may not say it, as a server's does. */
  savedAt?: string;
}

/** One machine's part of a snapshot to restore: its record, what runs there, what goes back. */
export interface Holder {
  /** `app`, or an extra server's name. */
  server: string;
  /** The machine in words: `the app's server`, `server data`, `your Portainer`. */
  name: string;
  about: About;
  /** `about.json`'s bytes, as read: the approval's hash covers them. */
  text: string;
  /** The image the service's container there runs now, by service. */
  images: ReadonlyMap<string, string>;
  /** Every part the plan has there. */
  planParts: readonly SnapshotPart[];
  /** The parts the restore puts back there. */
  parts: SnapshotPart[];
}

/** What each part of a mail server's snapshot holds. */
const MAILCOW_PART_WORDS: Readonly<Record<string, string>> = {
  "mailcow-settings": "mailcow's settings and the files you added to it",
  "mailcow-vmail": "the mail",
  "mailcow-crypt": "the keys that encrypt the mail",
  "mailcow-redis": "DKIM keys, quarantine settings and logs",
  "mailcow-rspamd": "what the spam filter learned",
  "mailcow-postfix": "mail waiting to be sent",
  "mailcow-mariadb": "domains, mailboxes, calendars and contacts",
};

/**
 * A part in words: `db (PostgreSQL)`, `sqlite (the app's SQLite files)`, `files (the app's kept
 * folder)`.
 */
export function partWords(part: Pick<SnapshotPart, "name" | "kind">): string {
  const kind =
    part.kind === "sqlite"
      ? "the app's SQLite files"
      : part.kind === "files"
        ? "the app's kept folder"
        : part.kind === "volume"
          ? "persistent volume"
          : part.kind === "gitea"
            ? "self-hosted Gitea data"
            : part.kind === "gitea-db"
              ? "self-hosted Gitea PostgreSQL"
              : part.kind === "game-backups"
                ? "the game-server agent's world backups"
                : part.kind === "game-data"
                  ? "the game's data folder"
                  : part.kind === "crypt-header"
                    ? "the encrypted container's LUKS2 header backup"
                    : part.kind === "storage-files"
                      ? "the storage server's files"
                      : part.kind === "mailcow"
                        ? (MAILCOW_PART_WORDS[part.name] ?? "mailcow's data")
                        : serviceSpec(part.kind).title;
  return `${part.name} (${kind})`;
}

/**
 * The parts each holder puts back: those its record holds a copy of that the plan still has
 * there, only `only` with `--only`.
 * @throws OpsCrewError `INVALID_INPUT` for an `--only` of no service with data,
 * `PHASE_PRECONDITION` when the snapshot holds no copy of it, or of anything the plan has.
 */
export function chooseParts(
  run: SnapshotRun,
  id: string,
  holders: readonly Omit<Holder, "parts">[],
  only: string | undefined,
): Holder[] {
  const { environment, flags } = run;
  const chosen = holders
    .map((holder) => {
      const copied = restorableNames(holder.about);
      const parts = holder.planParts.filter(
        (part) =>
          part.kind !== "crypt-header" &&
          copied.has(part.name) &&
          (only === undefined || part.name === only),
      );
      return { ...holder, parts };
    })
    .filter((holder) => holder.parts.length > 0);
  if (chosen.length > 0) return chosen;
  const names = holders.flatMap((holder) => holder.planParts.map((part) => part.name));
  if (only !== undefined && !names.includes(only)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${only} is no service with data in ${environment}. ${NOTHING_CHANGED}`,
      {
        hint: `Name one of ${listText(names)} with --only, then run \`opscrew restore ${id}${flags}\` again.`,
      },
    );
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The snapshot ${id} holds no copy of ${only ?? `any service ${environment} has now`}. ${NOTHING_CHANGED}`,
    { hint: `\`opscrew snapshot list${flags}\` shows what each snapshot holds.` },
  );
}

/**
 * Refuses, before any change, a snapshot of another version than `running` (the app's server's,
 * `sha256:<hex>`; empty when unknown), naming the rollback that restores it with its version, and
 * one that records no version; `--allow-other-version` restores the data alone. The user's own Docker
 * Swarm has no rollback: there it names the way back through a deploy.
 */
export function checkVersion(
  run: SnapshotRun,
  id: string,
  version: string,
  running: string,
  allow: boolean,
): void {
  if (allow || (version !== "" && version === running)) return;
  const { flags } = run;
  const alone = `to restore its data alone under the version that runs now, run \`opscrew restore ${id}${flags} --allow-other-version\``;
  if (version === "") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The snapshot ${id} records no version: no version was known when it was taken (before a first deploy, or with an older OpsCrew), so OpsCrew can't tell whether its data fits the version that runs now. ${NOTHING_CHANGED}`,
      { hint: `If you know it does, ${alone}.` },
    );
  }
  if (run.plan.target.provider === "localhost") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The snapshot ${id} was taken while another build ran on this computer (image ${shortDigest(version)}) than the one that runs now (${running === "" ? "unknown" : `image ${shortDigest(running)}`}). A local build gets a new image ID each time it is rebuilt, even from the same code, so its data may well fit. ${NOTHING_CHANGED}`,
      { hint: `If it does, ${alone}.` },
    );
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The snapshot ${id} was taken while another version ran (${shortDigest(version)}) than the one that runs now (${running === "" ? "unknown" : shortDigest(running)}), so its data may not fit it. ${NOTHING_CHANGED}`,
    {
      hint: isKubernetesTarget(run.plan.target)
        ? `To go back to that version with its data, run \`opscrew rollback --to ${shortDigest(version)}${flags}\` first, then this restore again; ${alone}.`
        : isOwnSwarmPlan(run.plan)
          ? `If you know that it fits, ${alone}. If not, put that version's code live first: undo the later commits on ${run.plan.cicd.branch}, push, and run \`opscrew provision${flags}\` once the image is built. Then restore with that option, since the new build has an image of its own.`
          : `To go back to that version with its data, run \`opscrew rollback --to ${shortDigest(version)}${flags} --database snapshot\`; ${alone}.`,
    },
  );
}

/** An image reference's `sha256:` digest, or the reference itself without one. */
export function digestOf(image: string): string {
  return /@(sha256:[0-9a-f]{64})$/.exec(image)?.[1] ?? image;
}

/**
 * Refuses, before any change, a stop-only service whose image now (its container's, or the plan's
 * pin without one) is not the one its copy was taken with, by their digests: its files may not open
 * in another version (Meilisearch's need the very same one). A copy that records no image is
 * refused unless `--allow-other-version`.
 */
export function checkImages(
  run: SnapshotRun,
  id: string,
  holders: readonly Holder[],
  allow: boolean,
): void {
  for (const holder of holders) {
    // A folder has no image of its own, also one the app stops for (`snapshot: "stopped"`).
    for (const part of holder.parts.filter((each) => !each.online && each.stopsApp !== true)) {
      const entry = holder.about.services.find((each) => each.name === part.name);
      const then = entry !== undefined && "image" in entry ? entry.image : undefined;
      const now = holder.images.get(part.name) ?? part.image;
      if (then === undefined) {
        if (allow) continue;
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `The snapshot ${id} does not record the image ${partWords(part)} ran when it was copied, and its files may open only in that very version. ${NOTHING_CHANGED}`,
          {
            hint: `If ${part.name} still runs the same version (${now}), run \`opscrew restore ${id}${run.flags} --allow-other-version\`; or leave it out and restore the others one at a time with --only.`,
          },
        );
      }
      if (now !== undefined && digestOf(then) === digestOf(now)) continue;
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${partWords(part)} ran ${then} when the snapshot ${id} was copied, and runs ${now} now: its files may not open in another version (Meilisearch's need the very same one), so OpsCrew does not put them back. ${NOTHING_CHANGED}`,
        { hint: "Restore the other services one at a time with --only, or take a new snapshot." },
      );
    }
  }
}

/** The restore's facts that change nothing but the approval's words. */
export interface RestoreApproval {
  id: string;
  holders: readonly Holder[];
  /** Where it is restored, in words: `on the app's server and server data`. */
  where: string;
  options: RestoreSnapshotOptions;
  /** True on servers and this computer, where a one-time approval file guards the script. */
  approvalFile: boolean;
  coldPostgres?: ColdPostgres;
  /** The restored services rotated since their copy, given their current values once back. */
  relogins?: readonly Relogin[];
  /** A native LinuxGSM game (093), which the restore stops and starts again. */
  game?: NativeGame;
  /**
   * In the user's Portainer: that an earlier restore left some of these services partly changed, and
   * what the app wrote to them since is replaced too.
   */
  earlier?: string;
  /**
   * On the user's own Docker Swarm: every service that stops, the copy taken first, and what of the
   * snapshot stays as it is; elsewhere the approval says it of the app.
   */
  stops?: string;
  /** In a cluster: how the copy is opened there, since this computer doesn't decrypt it. */
  key?: string;
  /** What an earlier restore left unfinished that this one doesn't put back, and its words. */
  left?: { services: readonly UnfinishedService[]; text: string };
}

/**
 * The SHA-256 the restore's approval is bound to: the environment, the snapshot's id, the services
 * put back on each machine, each machine's `about.json` bytes, where the copy comes from, and each
 * restored service rotated since with the generations it goes from and to (no value), what the
 * restore does with a native game's unit, what it says of an earlier restore, and what stops for it on
 * the user's own Docker Swarm.
 */
export function restoreHash(run: SnapshotRun, input: RestoreApproval): string {
  return sha256Hex(
    canonicalJson({
      environment: run.environment,
      id: input.id,
      ...(input.coldPostgres ? { coldPostgres: input.coldPostgres } : {}),
      from: input.options.from ?? "machines",
      allowOtherVersion: input.options.allowOtherVersion === true,
      parts: input.holders.map((holder) => ({
        server: holder.server,
        services: holder.parts.map((part) => part.name),
        about: holder.text,
      })),
      ...(input.relogins === undefined || input.relogins.length === 0
        ? {}
        : {
            relogins: input.relogins.map(({ server, service, from, to }) => ({
              server,
              service,
              from,
              to,
            })),
          }),
      ...(input.game === undefined
        ? {}
        : { game: { unit: input.game.unit, plan: input.game.plan } }),
      ...(input.earlier === undefined ? {} : { earlier: input.earlier }),
      ...(input.stops === undefined ? {} : { stops: input.stops }),
      ...(input.left === undefined
        ? {}
        : {
            unfinished: restoreHoldText(input.left.services.map((each) => ({ ...each, at: "0" }))),
          }),
    }),
  );
}

/**
 * Asks the restore's destroy-grade approval (`allowDestroy`, the environment's app name typed:
 * `--confirm` with `--approve <hash>` in a script, never `--yes`), its text naming what is lost:
 * everything written since the snapshot.
 * @throws OpsCrewError `APPROVAL_REFUSED` when it is not given.
 */
export async function approveRestore(run: SnapshotRun, input: RestoreApproval): Promise<void> {
  const { deps, plan, environment, flags } = run;
  const { id, holders, where, options } = input;
  const about = holders[0]?.about as About;
  const parts = holders.flatMap((holder) =>
    holder.parts.map((part) =>
      holders.length > 1 ? `${partWords(part)} on ${holder.name}` : partWords(part),
    ),
  );
  const names = holders.flatMap((holder) => holder.parts.map((part) => part.name));
  // Each server's part has its own time when a server took none of a later copy (#778).
  const apart = new Set(holders.map((holder) => formatUtc(holder.about.taken))).size > 1;
  const times = holders.map((holder) => `${formatUtc(holder.about.taken)} on ${holder.name}`);
  const lost = holders.map(
    (holder) =>
      `to ${listText(holder.parts.map((part) => part.name))} since ${formatUtc(holder.about.taken)}`,
  );
  const hash = restoreHash(run, input);
  const name = plan.app.name;
  const notCopied = notCopiedText(plan);
  const lines = [
    `The snapshot ${id} ${KIND_WORDS[about.kind]}, ${apart ? listText(times) : formatUtc(about.taken)}${options.from === "offsite" ? `, from its copy in the off-server ${offsiteNoun(plan)}` : ""}.`,
    `It puts back exactly as they were then${apart ? ", each at its own server's time" : ""}: ${listText(parts)}.`,
    `What is lost: everything written ${apart ? listText(lost) : `to ${listText(names)} since ${formatUtc(about.taken)}`}.`,
    ...(input.earlier === undefined ? [] : [input.earlier]),
    // A PostgreSQL's restore is SQL on its primary, which its standby follows (057, plan 22.); a
    // cold one replaces the primary's data folder with a new generation, which it can't follow.
    ...names.flatMap((service) => {
      const standby = plan.deployment.replicas?.[service];
      if (standby === undefined || standby.fencedAt !== undefined) return [];
      const where = serverWords(standby.server);
      return input.coldPostgres?.service === service
        ? [
            `The standby of ${service} on ${where} can't follow this restore: it replaces ${service}'s data folder with a new one. Copy the standby again afterwards with \`${REBUILD_COMMAND}\`.`,
          ]
        : [
            `The standby of ${service} on ${where} follows this restore through replication: it needs nothing more.`,
          ];
    }),
    ...(notCopied === undefined || options.only !== undefined ? [] : [notCopied]),
    ...(options.from === "offsite"
      ? [
          input.key ??
            `This computer downloads the copy and decrypts it with your key, then sends it ${where}; the key never leaves this computer.`,
        ]
      : []),
    ...(options.allowOtherVersion === true
      ? ["Only the data goes back (--allow-other-version): the version that runs now stays."]
      : []),
    ...reloginLines(input.relogins ?? []),
    ...(input.coldPostgres
      ? [
          `The replacement server has no existing generation for ${input.coldPostgres.service}. Its machine fingerprint is ${input.coldPostgres.machine}, and its Compose checksum is ${input.coldPostgres.compose}.`,
          ...(input.coldPostgres.fence?.authority === "deploy" && input.coldPostgres.archive
            ? [
                `The deploy login will ${input.coldPostgres.fence.parent === "absent" ? "create the missing private stock parent and " : ""}install the stock-path marker at /srv/data/${run.plan.app.name}/${input.coldPostgres.service} and prepare the private generation directory. The old deployment cannot initialize an empty database there.`,
              ]
            : []),
          input.coldPostgres.archive
            ? `Restore archive SHA-256 ${input.coldPostgres.archive} into a network-isolated database, then install verified generation ${input.coldPostgres.generation} on this host. The app stays offline until its normal deployment.`
            : "This approval transfers the selected encrypted backup. After transfer, a separate approval names the archive checksum before its data is restored.",
        ]
      : input.game !== undefined
        ? nativeGameLines(input.game, input.left !== undefined)
        : [
            input.stops ??
              "While it runs, the app's requests wait and the app stops until its data is back. OpsCrew first copies the data as it is now, and puts that copy back if the restore fails.",
            // In a Portainer, an app that was stopped before stays so.
            ...(input.approvalFile && input.left === undefined
              ? [
                  `Then the app starts, also one that \`opscrew stop\` had stopped.${canClose(plan) ? " One closed for maintenance stays closed." : ""}`,
                ]
              : []),
          ]),
    ...(input.left === undefined ? [] : [input.left.text]),
    ...(holders.length > 1
      ? [
          "If the restore fails on one machine, OpsCrew puts back what it restored on the others too, under this approval.",
        ]
      : []),
    ...unseenDeployLines(run),
    input.approvalFile
      ? `Typing ${name} approves it. OpsCrew then leaves a one-time approval in the app's folder on each server that holds a part, valid for ${APPROVAL_SECONDS / 60} minutes, which the restore uses once.`
      : `Typing ${name} approves it.`,
    `Restore hash: ${hash}`,
  ];
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `Restore the snapshot ${id} of ${environment} ${where}`,
    details: lines.join("\n"),
    planHash: hash,
    allowDestroy: true,
    confirmPhrase: name,
  });
  if (approval.approved) return;
  const again = [
    `opscrew restore ${id}${flags}`,
    ...(options.only === undefined ? [] : [`--only ${options.only}`]),
    ...(options.allowOtherVersion === true ? ["--allow-other-version"] : []),
    ...(options.from === undefined ? [] : [`--from ${options.from}`]),
  ].join(" ");
  throw typedApprovalRefused(
    `The snapshot ${id} was not restored`,
    approval.reason,
    again,
    name,
    hash,
  );
}

/**
 * The refusal of an approval with a name typed (a restore's, a drill's): `what` did not happen,
 * with the approval's `reason`, and how to give it again by running `command`: typing `name`, or in
 * a script `--confirm <name> --approve <hash>`.
 */
export function typedApprovalRefused(
  what: string,
  reason: string | undefined,
  command: string,
  name: string,
  hash: string,
): OpsCrewError {
  return new OpsCrewError(
    "APPROVAL_REFUSED",
    `${what}${reason === undefined ? "" : `: ${reason}`}. ${NOTHING_CHANGED}`,
    {
      hint: `Run \`${command}\` again and type ${name} (in a script: --confirm ${name} --approve ${hash}).`,
    },
  );
}

/** The version a snapshot recorded: its part's on the app's server, else any part's. */
export function snapshotVersion(holders: readonly Pick<Holder, "server" | "about">[]): string {
  const app = holders.find((holder) => holder.server === APP_SERVER)?.about.version;
  return app !== undefined && app !== ""
    ? app
    : (holders.find((holder) => holder.about.version !== "")?.about.version ?? "");
}
