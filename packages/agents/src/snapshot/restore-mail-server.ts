/**
 * `opscrew restore <id>` of a mail server (feature 103, FR-10312, D8): mailcow's data and settings
 * replaced with a snapshot's, on a mailcow of the same release or a newer one, a new server's
 * included. The restore is a host plan, approved by its hash and the app's name typed:
 * - before the approval everything that can refuse it is read: the snapshot's record, the mailcow on
 *   the server, its release and its folder of mails;
 * - after it the copy off the server, when asked for, goes onto the server, everything the step
 *   itself would refuse is checked there, and what is there now is copied in a snapshot of its own;
 * - then every port is put on the server itself, the data is replaced, and mailcow's admin password
 *   is checked before the ports open again.
 * One that stops on the way leaves the ports on the server itself, and the error says how to go on.
 */
import {
  checkMailcowRestore,
  inspectMailcowRestore,
  MAILCOW_DIR,
  type MailcowFacts,
  planMailcowRestore,
} from "@opscrew/connector-ssh-host";
import { isUserFacingError, listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import { SNAPSHOT_FUNCTIONS, SNAPSHOT_SCRIPT, snapshotParts } from "@opscrew/iac-templates";
import { APP_SERVER, type MailServer, snapshotOffsiteOf } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import { NOTHING_CHANGED } from "../promote/shared";
import { mailcowApplySecrets } from "../provision/mailcow-secrets";
import { approveAndApplyHostPlan } from "../shared";
import {
  deployMailShell,
  type MailServerShell,
  readMailcow,
  savedPasswordChanged,
  savedPasswordText,
} from "../status/mailcow";
import { hostFailure, READ_TIMEOUT_MS, type ScriptHost, scriptCommand, serverHost } from "./hosts";
import type { RestoredSnapshot, RestoreSnapshotOptions } from "./restore-checks";
import {
  type BucketAbout,
  bucketAbout,
  bucketServers,
  copyToServer,
  type OffsiteBucket,
  offsiteBucket,
  offsiteNoun,
  type RestoreServices,
} from "./restore-offsite";
import type { SnapshotRun } from "./run";
import { type About, aboutOf, KIND_WORDS, readListing, SNAPSHOT_ID } from "./store";

/** How long the copy of what is there now may take. */
const TAKE_TIMEOUT_MS = 6 * 60 * 60_000;

/**
 * The id of the snapshot of what the restore of `id` replaces: `<id>before<n>`, the first that
 * isn't taken, so the plan's hash is the same until something changes on the server.
 */
export function beforeId(id: string, taken: ReadonlySet<string>): string {
  const base = id.replace(/before\d+$/, "");
  let n = 1;
  while (taken.has(`${base}before${n}`)) n++;
  return `${base}before${n}`;
}

/** The options of other apps' restores that a mail server has no use for. */
function refuseOptions(run: SnapshotRun, id: string, options: RestoreSnapshotOptions): void {
  const again = `opscrew restore ${id}${run.flags}${options.from === undefined ? "" : ` --from ${options.from}`}`;
  if (options.only !== undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `A mail server is restored as a whole: its mail, mailboxes and settings belong together, so --only does not work with one. ${NOTHING_CHANGED}`,
      { hint: `Run \`${again}\`.` },
    );
  }
  if (options.allowOtherVersion === true) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--allow-other-version does not work with a mail server: a snapshot goes onto the same mailcow or a newer one, which OpsCrew checks itself. ${NOTHING_CHANGED}`,
      { hint: `Run \`${again}\`.` },
    );
  }
}

/** What the record of a mail server's snapshot says of its mailcow; refused when it isn't whole. */
function settingsOf(
  run: SnapshotRun,
  about: About,
): { release: string; commit: string; hostname: string; maildir: string; leftOut: string[] } {
  const copied = new Map(
    about.services.flatMap((entry) => ("file" in entry ? [[entry.name, entry] as const] : [])),
  );
  const missing = snapshotParts(run.plan).filter((part) => !copied.has(part.name));
  const settings = copied.get("mailcow-settings");
  if (missing.length > 0 || settings?.commit === undefined || settings.hostname === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The snapshot ${about.id} is not a complete one of a mail server${missing.length === 0 ? "" : `: it has no ${listText(missing.map((part) => part.name))}`}. ${NOTHING_CHANGED}`,
      { hint: `\`opscrew snapshot list${run.flags}\` shows the others.` },
    );
  }
  return {
    release: settings.release ?? "unknown",
    commit: settings.commit,
    hostname: settings.hostname,
    maildir: settings.maildir ?? "",
    leftOut: settings.leftOut?.split(" ") ?? [],
  };
}

/** `the setting TZ`, `the settings TZ and LOG_LINES`. */
const settingsText = (names: readonly string[]) =>
  `the setting${names.length === 1 ? "" : "s"} ${listText(names)}`;

/** Why a restore leaves settings out, and what keeps them in the next snapshot. */
const UNSAFE_SETTINGS =
  "mailcow's scripts run mailcow.conf as commands, and what is written there could start one";

/**
 * What a mail server's new snapshot can't give back, by its record: named now, while the settings
 * are still at hand. Their names only: a value may be a secret.
 */
export function settingsLeftOutText(about: About | undefined): string | undefined {
  const names = (about?.services ?? []).flatMap((entry) =>
    "file" in entry && entry.leftOut !== undefined ? entry.leftOut.split(" ") : [],
  );
  if (names.length === 0) return undefined;
  const them = names.length === 1 ? "its value" : "each value";
  const fix = `Put ${them} in single quotes in ${MAILCOW_DIR}/mailcow.conf on the server, then take another snapshot.`;
  const database = names.filter((name) => name.startsWith("DB"));
  return database.length > 0
    ? `This snapshot can't be restored: mailcow's own restore needs ${settingsText(database)}, and ${UNSAFE_SETTINGS}. ${fix}`
    : `A restore of this snapshot would leave out ${settingsText(names)} (${UNSAFE_SETTINGS}). ${fix}`;
}

/** Refuses a snapshot that doesn't fit the mailcow on the server, before anything is approved. */
async function requireFits(
  run: SnapshotRun,
  shell: MailServerShell,
  mail: MailServer,
  about: About,
): Promise<ReturnType<typeof settingsOf>> {
  const { id } = about;
  const settings = settingsOf(run, about);
  if (settings.hostname !== mail.hostname) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The snapshot ${id} is of the mail server ${settings.hostname}, and this one is ${mail.hostname}. ${NOTHING_CHANGED}`,
      { hint: "Restore it on a mail server of the same name." },
    );
  }
  const now = await inspectMailcowRestore(shell.remote, {
    app: run.plan.app.name,
    hostname: mail.hostname,
    commit: settings.commit,
    privilege: shell.privilege,
    ...(shell.rootImage === undefined ? {} : { rootImage: shell.rootImage }),
  });
  if (now.release === "older") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The snapshot ${id} is of mailcow ${settings.release}, and ${shell.words} runs an older one, which may not read its data. ${NOTHING_CHANGED}`,
      {
        hint: `Update mailcow there first (\`cd ${MAILCOW_DIR} && ./update.sh\`, as root), then restore again.`,
      },
    );
  }
  if (now.maildir !== settings.maildir) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The snapshot ${id} keeps the mails in another folder of each mailbox (MAILDIR_SUB) than the mailcow on ${shell.words}, so its mail would not be found. ${NOTHING_CHANGED}`,
      {
        hint: `Set MAILDIR_SUB=${settings.maildir} in ${MAILCOW_DIR}/mailcow.conf there, run \`docker compose up -d\` in that folder, then restore again.`,
      },
    );
  }
  return settings;
}

/** Copies what is there now into the snapshot `id`, without waiting for its off-server copy. */
async function takeBefore(run: SnapshotRun, host: ScriptHost, id: string): Promise<void> {
  const command = [
    `[ -f ${SNAPSHOT_SCRIPT} ] || exit 4`,
    "exec 7> .start.lock",
    "flock 7",
    SNAPSHOT_FUNCTIONS,
    `snapshot_cmd_take manual --id ${id}`,
  ].join("\n");
  run.deps.reporter.step(`Copying what ${host.name} has now into the snapshot ${id}`);
  const result = await host.run(command, TAKE_TIMEOUT_MS);
  if (result.exitCode === 0) {
    await run.deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "take a snapshot",
      target: host.audit,
      detail: `${id}: the mail server before a restore`,
    });
    return;
  }
  const error = hostFailure(run, host, result, "copy what is there now");
  throw new OpsCrewError(error.code, `${error.message} ${NOTHING_CHANGED}`, {
    ...(error.hint === undefined ? {} : { hint: error.hint }),
  });
}

/** What a restore that failed left on the server, and how to go on. */
function stoppedError(
  run: SnapshotRun,
  input: { id: string; error: unknown; facts: MailcowFacts | undefined; words: string },
): OpsCrewError {
  const { id, facts, words } = input;
  const { flags } = run;
  const provision = `\`opscrew provision${flags}\``;
  const error = isUserFacingError(input.error) ? input.error : undefined;
  const cause = error?.message ?? "The restore stopped.";
  const code = error instanceof OpsCrewError ? error.code : "COMMAND_FAILED";
  if (facts === undefined) {
    return new OpsCrewError(
      code,
      `${cause} OpsCrew could not read the mail server after it, so it can't say how far the restore came. From the moment it replaces anything until it is finished, mailcow's ports are only on the server itself.`,
      {
        hint: `Once ${words} answers, \`opscrew status${flags}\` says how it is; \`opscrew restore ${id}${flags}\` starts the restore again.`,
      },
    );
  }
  if (facts.restoring !== undefined) {
    const { safety } = facts.restoring;
    return new OpsCrewError(
      code,
      `${cause} The restore stopped halfway: mailcow's ports are only on the server itself, so nobody reaches it, no mail comes in and none goes out.`,
      {
        hint: `Fix what it names, then run \`opscrew restore ${facts.restoring.id}${flags}\` again: it starts over from the snapshot.${
          safety === undefined || safety === facts.restoring.id
            ? ""
            : ` To go back to what was there before, run \`opscrew restore ${safety}${flags}\`.`
        } ${provision} changes nothing until one of them is finished.`,
      },
    );
  }
  if (facts.ports !== "open") {
    return new OpsCrewError(
      code,
      `${cause} mailcow's ports are not open to the internet, so no mail comes in.`,
      {
        hint: `Run ${provision}: it checks mailcow's admin password and opens the ports. \`opscrew status${flags}\` says how the mail server is.`,
      },
    );
  }
  return new OpsCrewError(code, cause, {
    hint: error?.hint ?? `Run \`opscrew restore ${id}${flags}\` again.`,
  });
}

/** The snapshot's record: on the server, else in the off-server copy when it was asked for. */
async function recordFor(
  run: SnapshotRun,
  services: RestoreServices,
  id: string,
  options: RestoreSnapshotOptions,
  stdout: string,
): Promise<{ record: BucketAbout; bucket?: OffsiteBucket }> {
  const { plan, environment, flags } = run;
  for (const raw of stdout.split(/\r?\n/)) {
    const text = raw.trim();
    const about = text.startsWith("{") ? aboutOf(text) : undefined;
    if (about?.id === id) return { record: { about, text } };
  }
  const offsite = options.from === "offsite";
  if (offsite) {
    const bucket = (await offsiteBucket(
      run,
      services,
      `opscrew restore ${id}${flags} --from offsite`,
    )) as OffsiteBucket;
    if ((await bucketServers(run, bucket, id)).includes(APP_SERVER)) {
      const identity = options.identity as string;
      return { record: await bucketAbout(run, bucket, identity, id, APP_SERVER), bucket };
    }
  }
  const noun = offsiteNoun(plan);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${environment} has no snapshot ${id}${offsite ? `, on the server or in its off-server ${noun}` : ""}. ${NOTHING_CHANGED}`,
    {
      hint: `\`opscrew snapshot list${flags}\` shows its snapshots${!offsite && snapshotOffsiteOf(plan) !== undefined ? `; one only in the off-server ${noun} is restored with \`opscrew restore ${id}${flags} --from offsite\`` : ""}.`,
    },
  );
}

/**
 * Restores the snapshot `id` on the mail server of `run`.
 * @throws OpsCrewError `INVALID_INPUT` or `PHASE_PRECONDITION` for each refusal, before any change;
 * `APPROVAL_REFUSED` when it is not approved; the failed step's error otherwise, saying what is
 * exposed and how to go on.
 */
export async function restoreMailServer(
  run: SnapshotRun,
  mail: MailServer,
  services: RestoreServices,
  id: string,
  options: RestoreSnapshotOptions,
): Promise<RestoredSnapshot> {
  const { deps, plan, environment, flags } = run;
  refuseOptions(run, id, options);
  const again = `opscrew restore ${id}${flags}${options.from === undefined ? "" : ` --from ${options.from}`}`;
  const adapter = services.serverHost;
  const deployed = await deployMailShell(deps, plan, services);
  if (deployed === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew has no login to the mail server on this computer. ${NOTHING_CHANGED}`,
      {
        hint: "Run the command on the computer that ran `opscrew provision`, or bring its secrets here with `opscrew secrets restore`.",
      },
    );
  }
  const shell: MailServerShell =
    adapter === undefined
      ? deployed
      : { ...deployed, apply: (...input) => adapter.apply(...input) };

  // 1. The mailcow there and the snapshot, read-only.
  const before = await readMailcow(deps, shell, plan, mail);
  if (!before.installed) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `There is no mailcow on ${shell.words} yet to restore the snapshot ${id} on. ${NOTHING_CHANGED}`,
      { hint: `Run \`opscrew provision${flags}\` first, then \`${again}\`.` },
    );
  }
  const host = await serverHost(run, APP_SERVER);
  const listed = await host.run(scriptCommand(["list"]), READ_TIMEOUT_MS);
  if (listed.exitCode !== 0) throw hostFailure(run, host, listed, "read its snapshots");
  const { record, bucket } = await recordFor(run, services, id, options, listed.stdout);
  const settings = await requireFits(run, shell, mail, record.about);

  // 2. What is there now goes into a snapshot first, unless there is nothing whole to copy.
  const unfinished = before.restoring;
  const take = unfinished === undefined && before.running;
  const safety = take
    ? beforeId(id, new Set(readListing(listed.stdout).abouts.map((about) => about.id)))
    : unfinished?.safety !== undefined && SNAPSHOT_ID.test(unfinished.safety)
      ? unfinished.safety
      : undefined;
  const name = plan.app.name;
  const intro = [
    `The snapshot ${id} ${KIND_WORDS[record.about.kind]}, ${formatUtc(record.about.taken)}, of mailcow ${settings.release}. The restore puts it in place of everything mailcow on ${shell.words} has now: every mail that came or was sent since then is lost, and so is every mailbox, domain, password and setting changed since.`,
    `While it runs, the mail server answers nobody. Other mail servers usually try again for a few days, so mail sent to you meanwhile arrives later.`,
    take
      ? `First OpsCrew checks the snapshot ${id} and the server's disk, then copies what is there now into the snapshot ${safety}, which \`opscrew restore ${safety}${flags}\` puts back. It is not put back by itself if the restore fails.`
      : unfinished !== undefined
        ? `An earlier restore stopped halfway, so what is there now is not copied.${safety === undefined ? "" : ` What was there before that restore is the snapshot ${safety}.`}`
        : "mailcow does not run, so what is there now can't be copied first: it is lost.",
    ...(bucket === undefined
      ? []
      : [
          `This computer downloads the copy from the off-server ${bucket.noun} and decrypts it with your key, then sends it to ${shell.words}; the key never leaves this computer.`,
        ]),
    ...(settings.leftOut.length === 0
      ? []
      : [
          `The restore leaves out ${settingsText(settings.leftOut)} of the snapshot's mailcow.conf (${UNSAFE_SETTINGS}). The server keeps its own; set them again there afterwards if they differ.`,
        ]),
    "The mail that waited to be sent when the snapshot was taken is sent again, also if it went out since.",
    `Typing ${name} approves it.`,
  ];

  // 3. The host plan: the data, the admin password, the ports.
  let started = false;
  try {
    await approveAndApplyHostPlan(deps, {
      plan: planMailcowRestore({
        app: name,
        hostname: mail.hostname,
        domain: mail.domain,
        id,
        about: sha256Hex(record.text),
        ...(safety === undefined ? {} : { safety }),
      }),
      remote: shell.remote,
      apply: async (remote, approved, applyOptions) => {
        if (bucket !== undefined) {
          deps.reporter.step(`Downloading the copy ${id} and sending it to ${shell.words}`);
          await copyToServer(run, services, bucket, options.identity as string, host, {
            id,
            server: APP_SERVER,
            record,
          });
        }
        // A copy of what is there only for a restore the server doesn't refuse.
        if (take && safety !== undefined) {
          deps.reporter.step(`Checking the snapshot ${id} on ${shell.words}`);
          await checkMailcowRestore(shell.remote, {
            app: name,
            hostname: mail.hostname,
            id,
            about: sha256Hex(record.text),
            privilege: shell.privilege,
            ...(shell.rootImage === undefined ? {} : { rootImage: shell.rootImage }),
          });
          await takeBefore(run, host, safety);
        }
        deps.reporter.step(`Restoring the snapshot ${id} on ${shell.words}`);
        started = true;
        return shell.apply(remote, approved, {
          ...applyOptions,
          ...(shell.rootImage === undefined ? {} : { rootImage: shell.rootImage }),
        });
      },
      verifyLogin: async () => true,
      title: `Restore the snapshot ${id} of ${environment} on ${shell.words}`,
      intro,
      server: shell.words,
      planOf: `the restore of mailcow on ${shell.words}`,
      upToDate: "Nothing to restore.",
      command: again,
      phase: "provision",
      allowDestroy: true,
      confirmPhrase: name,
      auditAs: "mail server restore",
      secrets: async (steps) =>
        // The database keeps its own password: only the published one is ever replaced.
        mailcowApplySecrets(deps, steps, { there: true, secured: true }),
    });
  } catch (error) {
    if (!started) throw error;
    const facts = await readMailcow(deps, shell, plan, mail).catch(() => undefined);
    throw stoppedError(run, { id, error, facts, words: shell.words });
  }

  // 4. What the snapshot changed for the user.
  const after = await readMailcow(deps, shell, plan, mail);
  deps.reporter.success(
    `Restored the snapshot ${id} on ${shell.words}. mailcow refuses its published admin password and its ports are open.`,
  );
  if (before.dkim === undefined || before.dkim.value !== after.dkim?.value) {
    deps.reporter.warn(
      `The DKIM key of ${mail.domain} is the snapshot's now. Run \`opscrew provision${flags}\` to set its DNS record to it; until then other mail servers may refuse or distrust your mail.`,
    );
  }
  const leftOut = after.settingsLeftOut ?? [];
  if (leftOut.length > 0) {
    deps.reporter.warn(
      `OpsCrew left out ${settingsText(leftOut)} of the snapshot's mailcow.conf: ${UNSAFE_SETTINGS}. The server keeps its own; to change that, set ${leftOut.length === 1 ? "it" : "them"} again in ${MAILCOW_DIR}/mailcow.conf on ${shell.words}, in single quotes, then run \`docker compose up -d\` in that folder.`,
    );
  }
  if (after.overrideAside === true) {
    deps.reporter.warn(
      `The snapshot's docker-compose.override.yml would have opened a port of its own, so OpsCrew left it out. It is in ${MAILCOW_DIR}/docker-compose.override.yml.restored on ${shell.words}.`,
    );
  }
  if (await savedPasswordChanged(deps, shell, plan, mail, after)) {
    deps.reporter.warn(savedPasswordText(deps.paths));
  }
  return {
    id,
    where: `on ${shell.words}`,
    services: snapshotParts(plan).map((part) => ({ name: part.name, server: APP_SERVER })),
    saved: take && safety !== undefined ? { [APP_SERVER]: safety } : {},
  };
}
