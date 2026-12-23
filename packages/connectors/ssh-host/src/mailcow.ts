// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * mailcow on a server of its own (feature 103): the host steps that install it, replace its
 * published admin password and open its ports, their inspection and its removal.
 *
 * mailcow starts with an admin whose password is public. Docker's published ports pass by the
 * server's own firewall, so what keeps that login away from the internet is where mailcow publishes
 * its ports, which `mailcow.conf` says:
 *
 * - `mailcow-install` writes every web and mail port onto the server's own address (127.0.0.1)
 *   before the first start, and stops mailcow when Docker published one anywhere else. Docker keeps
 *   a container's ports over a restart and a reboot, so they stay there.
 * - `mailcow-admin` replaces the password and asks mailcow again with both: the new one must log in
 *   and the published one must be refused.
 * - `mailcow-open` asks once more, and only then publishes the ports on every address.
 *
 * Every step reads what is there first, so a stopped run goes on where it stopped, and an answer
 * that isn't exactly the expected one stops the run with the ports as they are.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import { appDirs } from "./constants";
import {
  MAIL_SERVER_HOST_NEEDS,
  MAILCOW_BACKUP_SCRIPT,
  MAILCOW_DIR,
  MAILCOW_LOG,
  MAILCOW_PROJECT,
  MAILCOW_SERVICES,
  MAILCOW_STATE_DIR,
  MAILCOW_WORK_DIR,
  mailcowSnapshotCron,
} from "./mailcow-constants";
import { MAILCOW_FUNCTIONS, MAILCOW_PORT_LIST, MAILCOW_REQUIREMENTS } from "./mailcow-shell";
import { linesOf } from "./parse";
import { callOptions, type HostPrivilege, readAsRoot, readFailure, rootCall } from "./privilege";
import { APT_FUNCTIONS, buildScript, FAIL_FUNCTION, type ScriptParams } from "./shell";
import type { StepScripts } from "./steps";
import {
  AppNameSchema,
  HOST_PLAN_SCHEMA_VERSION,
  type HostFinding,
  HostnameSchema,
  type HostPlan,
  type HostStep,
} from "./types";

/** The password mailcow starts with, as its own documentation prints it. Never a secret. */
const PUBLISHED_PASSWORD = "moohoo";

/** The packages mailcow's installer needs, beside Docker. */
const PACKAGES = "git openssl curl jq gawk coreutils grep ca-certificates";

const MINUTE = 60_000;

/** The pinned release: where it is, its tag and the commit the tag must name. */
const ReleaseSchema = z.strictObject({
  url: z.literal("https://github.com/mailcow/mailcow-dockerized"),
  tag: z.string().regex(/^20\d\d-\d\d[a-z]?$/, { message: "must be a mailcow release" }),
  commit: z.string().regex(/^[0-9a-f]{40}$/, { message: "must be a full commit" }),
});
export type MailcowRelease = z.infer<typeof ReleaseSchema>;

/** What every mailcow step names: the app, the server's mail name and its mail domain. */
const StepParamsSchema = z.strictObject({
  app: AppNameSchema,
  hostname: HostnameSchema,
  domain: HostnameSchema,
});

const InstallParamsSchema = StepParamsSchema.extend({
  timezone: z
    .string()
    .max(64)
    .regex(/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/, {
      message: "must be a time zone",
    }),
  ...ReleaseSchema.shape,
  /** OpsCrew created the server: it may add swap and turn the system's own firewall off. */
  created: z.boolean(),
});

const RemoveParamsSchema = z.strictObject({
  app: AppNameSchema,
  remove: z.literal(true),
  purgeData: z.boolean().optional(),
});

/** What {@link planMailcow} sets up. */
export type DesiredMailcow = z.input<typeof InstallParamsSchema>;

const PROBLEMS = [
  "memory",
  "swap",
  "disk",
  "arch",
  "system",
  "container-host",
  "firewall",
  "other-container",
  "volumes",
  "other-app",
  "foreign",
  "port",
  "docker",
] as const;

/** What the inspection reads of mailcow and of what it needs ({@link inspectMailcow}). */
export const MailcowFactsSchema = z.strictObject({
  /** What keeps mailcow off the server; `docker` only says that the setup installs it first. */
  problems: z.array(z.strictObject({ what: z.enum(PROBLEMS), detail: z.string().max(200) })),
  /** mailcow's folder: this app's, someone else's, or not there. */
  folder: z.enum(["absent", "ours", "foreign"]),
  /** The name in `mailcow.conf`. */
  hostname: HostnameSchema.optional(),
  commit: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
  /** The release its web page names (`2026-12a`). */
  version: z.string().max(60).optional(),
  installed: z.boolean(),
  running: z.boolean(),
  /** OpsCrew confirmed the new admin password and that the published one no longer works. */
  secured: z.boolean(),
  /** What mailcow says to the published admin password now; `unasked` while it isn't installed. */
  published: z.enum(["refused", "accepted", "unknown", "unasked"]),
  /** Where Docker publishes mailcow's ports: on the server itself, to everyone, or in between. */
  ports: z.enum(["none", "closed", "open", "mixed"]),
  /** The mail domain is set up, with its DKIM key. */
  domainReady: z.boolean(),
  dkim: z.strictObject({ selector: z.string(), value: z.string() }).optional(),
  /** The snapshot whose restore stopped halfway, and the one of what was there before it. */
  restoring: z.strictObject({ id: z.string(), safety: z.string().optional() }).optional(),
  /** A restore set the snapshot's `docker-compose.override.yml` aside, which opened a port. */
  overrideAside: z.boolean().optional(),
  /** The settings of the snapshot the last restore left out: their values could run as a command. */
  settingsLeftOut: z.array(z.string()).optional(),
  /** The snapshots' files on the server, by their SHA-256 (`none`), and their hourly cron line. */
  snapshots: z
    .strictObject({
      backup: z.string(),
      script: z.string(),
      offsite: z.string(),
      scheduled: z.boolean(),
    })
    .optional(),
  /** Every container of mailcow: its service, state (`running`) and health (`healthy`, or `none`). */
  containers: z.array(
    z.strictObject({ service: z.string(), state: z.string(), health: z.string() }),
  ),
});
export type MailcowFacts = z.infer<typeof MailcowFactsSchema>;

/** The parameters every mailcow script gets. `ASK_SECONDS`: the longest one question may take. */
export function scriptParams(app: string, hostname: string, more: ScriptParams = {}): ScriptParams {
  return {
    APP: app,
    HOST: hostname,
    MAILCOW_DIR,
    WORK_DIR: MAILCOW_WORK_DIR,
    STATE_DIR: MAILCOW_STATE_DIR,
    PROJECT: MAILCOW_PROJECT,
    SERVICES: MAILCOW_SERVICES.join(" "),
    PORTS: MAILCOW_PORT_LIST,
    LOG: MAILCOW_LOG,
    PUBLISHED: PUBLISHED_PASSWORD,
    ASK_SECONDS: 60,
    WAIT_TRIES: 120,
    ...more,
  };
}

const needParams = (created: boolean): ScriptParams => ({
  CREATED: created,
  NEED_MEMORY_MB: MAIL_SERVER_HOST_NEEDS.memoryMb,
  NEED_SWAP_MB: MAIL_SERVER_HOST_NEEDS.swapMb,
  NEED_DISK_GB: MAIL_SERVER_HOST_NEEDS.diskGb,
});

const FUNCTIONS = `${FAIL_FUNCTION}\n${MAILCOW_FUNCTIONS}`;

/** The functions of the steps on mailcow's data (`mailcow-data.ts`). */
export const MAILCOW_SCRIPT_FUNCTIONS = FUNCTIONS;

/**
 * `domain_ready`: mailcow has the mail domain and a DKIM key for it; sets `$dkim`. mailcow gives a
 * long key as quoted pieces, whose quotes go.
 */
const DOMAIN_FUNCTIONS = `flat() { printf '%s' "$1" | tr -d ' \\n' | sed 's|\\\\/|/|g'; }
domain_ready() {
  answer=$(api GET "get/domain/$DOMAIN") || return 1
  case "$(flat "$answer")" in *"\\"domain_name\\":\\"$DOMAIN\\""*) ;; *) return 1 ;; esac
  dkim_ready
}
dkim_ready() {
  dkim=$(api GET "get/dkim/$DOMAIN") || return 1
  dkim=$(flat "$dkim" | sed 's/\\\\"//g')
  case "$dkim" in *'"dkim_txt":"v=DKIM1;'*) ;; *) return 1 ;; esac
}`;

/** The read-only inspection's script. */
function inspectScript(app: string, hostname: string, domain: string, created: boolean): string {
  return buildScript(
    "mailcow.inspect",
    scriptParams(app, hostname, {
      ...needParams(created),
      DOMAIN: domain,
      ASK_SECONDS: 10,
      APP_DIR: appDirs(app).app,
      BACKUP_SCRIPT: MAILCOW_BACKUP_SCRIPT,
      CRON_LINE: mailcowSnapshotCron(app),
    }),
    `${FUNCTIONS}
${MAILCOW_REQUIREMENTS}
${DOMAIN_FUNCTIONS}
{ problems; docker_problem; } | while IFS= read -r line; do printf 'problem=%s\\n' "$line"; done
if [ ! -e "$MAILCOW_DIR" ]; then echo folder=absent; exit 0; fi
if ! is_ours; then echo folder=foreign; exit 0; fi
echo folder=ours
if [ -f "$MAILCOW_DIR/mailcow.conf" ]; then echo "hostname=$(conf_value MAILCOW_HOSTNAME)"; fi
echo "commit=$(git -C "$MAILCOW_DIR" rev-parse HEAD 2>/dev/null || true)"
if marked installed; then echo installed=true; fi
if marked secured; then echo secured=true; fi
if marked restoring; then echo "restoring=$(cat "$STATE_DIR/restoring")"; fi
if [ -f "$MAILCOW_DIR/docker-compose.override.yml.restored" ]; then echo override=aside; fi
if marked left-out; then echo "leftout=$(cat "$STATE_DIR/left-out")"; fi
sum_of() { if [ -f "$1" ] && [ ! -L "$1" ]; then sha256sum < "$1" | cut -d ' ' -f 1; else echo none; fi; }
echo "snapshots=$(sum_of "$BACKUP_SCRIPT") $(sum_of "$APP_DIR/snapshot.sh") $(sum_of "$APP_DIR/offsite.env") $(crontab -u deploy -l 2>/dev/null | grep -cxF "$CRON_LINE")"
docker ps -a --filter "label=com.docker.compose.project=$PROJECT" --format 'container={{.Label "com.docker.compose.service"}} {{.State}} {{.Status}}' 2>/dev/null || true
published=$(bindings 2>/dev/null) || published=''
if [ -z "$published" ]; then echo ports=none
elif ports_closed; then echo ports=closed
elif ports_open; then echo ports=open
else echo ports=mixed; fi
if ! running; then exit 0; fi
echo running=true
echo "published=$(login "$PUBLISHED")"
answer=$(api GET get/status/version) || answer=''
version=$(flat "$answer" | sed -n 's/.*"version":"\\([A-Za-z0-9._-]*\\)".*/\\1/p')
[ -z "$version" ] || echo "version=$version"
if domain_ready; then
  echo domain=ready
  printf 'dkim=%s\\n' "$(printf '%s' "$dkim" | sed -n 's/.*"dkim_selector":"\\([^"]*\\)".*/\\1/p') $(printf '%s' "$dkim" | sed -n 's/.*"dkim_txt":"\\([^"]*\\)".*/\\1/p')"
fi`,
    { tolerant: true },
  );
}

/** `Up 5 minutes (healthy)` as `healthy`; `none` for a container without a health check. */
function healthOf(status: string): string {
  return /\((healthy|unhealthy|health: starting)\)/.exec(status)?.[1] ?? "none";
}

/** Parses the lines of `mailcow.inspect`. */
export function parseMailcowFacts(stdout: string): MailcowFacts {
  const facts: MailcowFacts = {
    problems: [],
    folder: "absent",
    installed: false,
    running: false,
    secured: false,
    published: "unasked",
    ports: "none",
    domainReady: false,
    containers: [],
  };
  for (const line of linesOf(stdout)) {
    const [, key, value = ""] = /^([a-z]+)=(.*)$/.exec(line) ?? [];
    if (key === undefined || value === "") continue;
    if (key === "problem") {
      const at = value.indexOf("|");
      const what = z.enum(PROBLEMS).parse(value.slice(0, at));
      facts.problems.push({ what, detail: value.slice(at + 1, at + 201) });
    } else if (key === "container") {
      const [service = "", state = "", ...status] = value.split(" ");
      facts.containers.push({ service, state, health: healthOf(status.join(" ")) });
    } else if (key === "dkim") {
      const at = value.indexOf(" ");
      const [selector, txt] = [value.slice(0, at), value.slice(at + 1)];
      if (/^[A-Za-z0-9._-]{1,63}$/.test(selector) && /^v=DKIM1;[A-Za-z0-9=;:+/ ]+$/.test(txt)) {
        facts.dkim = { selector, value: txt };
      }
    } else if (key === "restoring") {
      const [id = "", safety = "none"] = value.split(" ");
      facts.restoring = { id, ...(safety === "none" ? {} : { safety }) };
    } else if (key === "override") facts.overrideAside = true;
    else if (key === "leftout") {
      facts.settingsLeftOut = value.split(" ").filter((name) => /^[A-Z_]+$/.test(name));
    } else if (key === "snapshots") {
      const [backup = "none", script = "none", offsite = "none", lines = "0"] = value.split(" ");
      facts.snapshots = { backup, script, offsite, scheduled: lines === "1" };
    } else if (key === "folder" || key === "published" || key === "ports") {
      Object.assign(facts, { [key]: value });
    } else if (key === "hostname" || key === "commit" || key === "version") {
      const schema = MailcowFactsSchema.shape[key];
      if (schema.safeParse(value).success) facts[key] = value;
    } else if (key === "installed" || key === "running" || key === "secured") {
      facts[key] = value === "true";
    } else if (key === "domain") facts.domainReady = value === "ready";
  }
  return MailcowFactsSchema.parse(facts);
}

/** Reads mailcow's state on the server and what keeps it off it; changes nothing. */
export async function inspectMailcow(
  remote: RemoteExec,
  options: {
    app: string;
    hostname: string;
    domain: string;
    /** OpsCrew created the server. */
    created: boolean;
    privilege: HostPrivilege;
    /** The image root steps run in with the `docker` privilege. */
    rootImage?: string;
  },
): Promise<MailcowFacts> {
  const { app, hostname, domain } = StepParamsSchema.parse({
    app: options.app,
    hostname: options.hostname,
    domain: options.domain,
  });
  const result = await readAsRoot(
    remote,
    options.privilege,
    options.rootImage,
    inspectScript(app, hostname, domain, options.created),
    "OpsCrew could not check the server for mailcow.",
  );
  if (result.exitCode !== 0) {
    throw readFailure(
      result,
      "OpsCrew could not read what mailcow needs on the server.",
      "Check that the server answers over SSH, then try again.",
    );
  }
  return parseMailcowFacts(result.stdout);
}

/**
 * Whether mailcow's admin can log in with `password`, which goes to the server on standard input:
 * `refused` only when mailcow says so, `unknown` for any other answer. Changes nothing.
 */
export async function askMailcowPassword(
  remote: RemoteExec,
  options: {
    app: string;
    hostname: string;
    password: string;
    privilege: HostPrivilege;
    rootImage?: string;
  },
): Promise<"accepted" | "refused" | "unknown"> {
  const { app, hostname } = StepParamsSchema.pick({ app: true, hostname: true }).parse({
    app: options.app,
    hostname: options.hostname,
  });
  if (!/^[A-Za-z0-9]{20,128}$/.test(options.password)) return "unknown";
  const script = buildScript(
    "mailcow.password",
    scriptParams(app, hostname, { ASK_SECONDS: 20 }),
    `${FUNCTIONS}
IFS= read -r password || password=''
is_ours && [ -n "$password" ] && running || { echo password=unknown; exit 0; }
echo "password=$(login "$password")"`,
    { tolerant: true },
  );
  const call = rootCall(options.privilege, script, `${options.password}\n`, options.rootImage);
  const result = await remote.run(call.command, callOptions(call, 60_000)).catch(() => undefined);
  const answer = /^password=(accepted|refused)$/m.exec(result?.stdout ?? "")?.[1];
  return answer === "accepted" || answer === "refused" ? answer : "unknown";
}

const gib = (mb: string) => String(Math.round((Number(mb) / 1024) * 10) / 10);
const NOTHING_ELSE =
  "mailcow needs a server of its own, because three of its containers can control the whole server";

/** One requirement the server misses, in plain English with what to do about it. */
function problemFinding(problem: MailcowFacts["problems"][number], command: string): HostFinding {
  const { what, detail } = problem;
  const again = `then run ${command} again`;
  const [message, hint] = ((): [string, string] => {
    switch (what) {
      case "memory":
        return [
          `The server has ${gib(detail)} GiB of memory, and mailcow needs 6 GiB.`,
          `Give the server at least 6 GiB of memory (8 GiB is what mailcow advises), ${again}.`,
        ];
      case "swap":
        return [
          `The server has ${gib(detail)} GiB of swap, and mailcow needs 1 GiB.`,
          `Add a swap file of 1 GiB or more on the server, ${again}.`,
        ];
      case "disk":
        return [
          `The server has ${detail} GiB of free disk where mailcow goes, and mailcow needs ${MAIL_SERVER_HOST_NEEDS.diskGb} GiB before any mail.`,
          `Free some space or enlarge the disk, ${again}.`,
        ];
      case "arch":
        return [
          `mailcow does not run on this server's processor (${detail}).`,
          "Choose an x86-64 or ARM64 server.",
        ];
      case "system":
        return [
          `The server runs ${detail || "a system OpsCrew does not know"}, which mailcow does not support or OpsCrew does not set up.`,
          "Choose a server with Ubuntu 22.04 or newer, or Debian 11 to 13.",
        ];
      case "container-host":
        return [
          `The server is itself a container (${detail}), where mailcow does not run.`,
          "Choose a full virtual machine (KVM) or a dedicated server.",
        ];
      case "firewall":
        return [
          `${detail} is on, and mailcow does not work beside it: mailcow manages the server's firewall rules itself.`,
          `Turn ${detail} off (${detail === "ufw" ? "sudo ufw disable" : "sudo systemctl disable --now firewalld"}); your provider's firewall can stay. Then run ${command} again.`,
        ];
      case "other-container":
        return [
          `The server already runs the container "${detail}", and ${NOTHING_ELSE}.`,
          `Choose a server nothing else runs on, or remove the container, ${again}.`,
        ];
      case "other-app":
        return [
          `The server already runs the OpsCrew app "${detail}", and ${NOTHING_ELSE}.`,
          `Choose a server nothing else runs on, or remove that app with \`opscrew destroy\`, ${again}.`,
        ];
      case "volumes":
        return [
          "The server still has the data of an earlier mailcow, without its settings.",
          `Remove its Docker volumes if you don't need that mail, or restore its folder ${MAILCOW_DIR}, ${again}.`,
        ];
      case "foreign":
        return [
          `There is a mailcow in ${detail} that OpsCrew did not install, and OpsCrew does not change it.`,
          "Choose another server, or keep managing that mailcow yourself.",
        ];
      case "port": {
        const [port = "", ...by] = detail.split(" ");
        return [
          `Port ${port} on the server is already used by ${by.join(" ") || "another program"}, and mailcow needs it.`,
          `Stop or remove that program, ${again}.`,
        ];
      }
      case "docker":
        return detail === "none"
          ? ["Docker is not running on the server.", `Start Docker, ${again}.`]
          : [
              `The server's Docker ${detail} is too old for mailcow, or has no Compose plugin.`,
              `Update Docker to version 28 or newer with its Compose plugin, ${again}.`,
            ];
    }
  })();
  return { code: `mailcow-${what}`, message, hint };
}

/**
 * What stops mailcow on this server (FR-10303), as findings; empty once it is installed, whose own
 * ports and containers are then in use. `beforeSetup`: Docker may be missing, since the server's
 * setup installs it.
 */
export function mailcowBlockers(
  facts: MailcowFacts,
  command: string,
  options: { beforeSetup?: boolean } = {},
): HostFinding[] {
  if (facts.folder === "ours" && facts.installed && facts.running) return [];
  return facts.problems
    .filter(
      ({ what, detail }) =>
        !(options.beforeSetup === true && what === "docker" && detail === "none"),
    )
    .map((problem) => problemFinding(problem, command));
}

/** The host plan that sets mailcow up (FR-10304 to FR-10307), from what `current` says is there. */
export function planMailcow(
  desired: DesiredMailcow,
  current: MailcowFacts,
  command: string,
): HostPlan {
  const parsed = InstallParamsSchema.safeParse(desired);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid mailcow host plan parameters (${issue?.path.join(".") || "mailcow"}: ${issue?.message ?? "invalid"}).`,
    );
  }
  const params = parsed.data;
  const { app, hostname, domain, tag, commit, created } = params;
  const findings = mailcowBlockers(current, command);
  if (current.hostname !== undefined && current.hostname !== hostname) {
    findings.push({
      code: "mailcow-hostname",
      message: `The mailcow on this server is named ${current.hostname}, and the plan names ${hostname}. OpsCrew does not rename a mail server.`,
      hint: `Set mailServer.hostname back to ${current.hostname} in opscrew/declared.yaml and run \`opscrew design\` again, or rename it as mailcow's documentation says first.`,
    });
  }
  if (current.installed && current.running && current.secured && current.published === "unknown") {
    findings.push({
      code: "mailcow-unclear",
      message:
        "mailcow did not answer clearly whether its published admin password still works, so OpsCrew changes nothing on it.",
      hint: `Check mailcow's own web page and its containers, then run ${command} again.`,
    });
  }
  if (current.restoring !== undefined) {
    const { id, safety } = current.restoring;
    findings.push({
      code: "mailcow-restoring",
      message: `A restore of the snapshot ${id} stopped halfway, so mailcow holds only part of its data. Its ports stay on the server itself until a restore is finished.`,
      hint: `Run \`opscrew restore ${id}\` again${safety === undefined ? "" : `, or \`opscrew restore ${safety}\` to put back what was there before it`}.`,
    });
  }
  const installed = current.folder === "ours" && current.installed && current.running;
  const secured = installed && current.secured && current.published === "refused";
  const ready = secured && current.domainReady;
  const open = ready && current.ports === "open";
  const blocked = findings.length > 0;
  const state = (done: boolean): HostStep["state"] =>
    done ? "in-place" : blocked ? "blocked" : "change";
  const step = (
    id: "mailcow-install" | "mailcow-admin" | "mailcow-open",
    title: string,
    done: boolean,
    stepParams: HostStep["params"],
    reason: string,
  ): HostStep => ({ id, title, state: state(done), scope: "app", params: stepParams, reason });
  const named = { app, hostname, domain };
  const own = created
    ? " Adds a swap file of 1 GiB when the server has less, and turns ufw off, which mailcow does not work beside."
    : "";
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app,
    findings,
    steps: [
      step(
        "mailcow-install",
        installed
          ? `mailcow for ${hostname} in ${MAILCOW_DIR}`
          : `Install mailcow ${tag} (commit ${commit}) for ${hostname} in ${MAILCOW_DIR}. Its installer runs as root, and three of its containers can control the whole server`,
        installed,
        params,
        installed
          ? "Already installed and running."
          : `Downloads the release from GitHub and checks its commit before anything of it runs. Its web and mail ports stay on the server itself.${own} Installs the packages it needs and lets Docker use IPv6 when the server has it.`,
      ),
      step(
        "mailcow-admin",
        `Replace mailcow's published admin password, and set up the mail domain ${domain} with its DKIM key`,
        ready,
        named,
        secured
          ? ready
            ? "Already done: the published password is refused."
            : "The published password is already refused; sets up the mail domain."
          : "Sets the password OpsCrew made, then checks that it works and that the published one is refused. Until then every port stays on the server itself.",
      ),
      step(
        "mailcow-open",
        `Open mailcow's ports to the internet: ${MAILCOW_PORT_LIST.split(" ").join(", ")} (TCP)`,
        open,
        named,
        open
          ? "Already open, and the published password is refused."
          : "Only after the published password is refused once more. mailcow then gets its certificate.",
      ),
    ],
  };
}

/** The admin password's and the ports' steps after a restore, both of which ask mailcow again. */
export function mailcowAccessSteps(named: {
  app: string;
  hostname: string;
  domain: string;
}): HostStep[] {
  return [
    {
      id: "mailcow-admin",
      title: `Check that mailcow refuses its published admin password, and that the mail domain ${named.domain} has its DKIM key`,
      state: "change",
      scope: "app",
      params: { ...named },
      reason:
        "The snapshot brings the admin password of its time back. OpsCrew replaces it only if it is the published one.",
    },
    {
      id: "mailcow-open",
      title: `Open mailcow's ports to the internet: ${MAILCOW_PORT_LIST.split(" ").join(", ")} (TCP)`,
      state: "change",
      scope: "app",
      params: { ...named },
      reason: "Only after the published password is refused once more.",
    },
  ];
}

/** The step that stops mailcow and, with `purgeData`, deletes it with all its mail. */
export function mailcowRemovalStep(app: string, purgeData: boolean): HostStep {
  AppNameSchema.parse(app);
  return {
    id: "mailcow-install",
    title: purgeData
      ? `Stop mailcow and delete it with all its mail, mailboxes and settings (${MAILCOW_DIR} and its Docker volumes)`
      : `Stop mailcow; its mail and settings stay on the server (${MAILCOW_DIR} and its Docker volumes)`,
    state: "change",
    scope: "app",
    params: { app, remove: true, ...(purgeData ? { purgeData: true } : {}) },
  };
}

export function invalidStep(id: string): OpsCrewError {
  return new OpsCrewError("INVALID_INPUT", `The host plan's "${id}" step is invalid.`);
}

const IPV6_FUNCTIONS = `host_ipv6() {
  [ -f /proc/net/if_inet6 ] && ! grep -qs '^1' /proc/sys/net/ipv6/conf/all/disable_ipv6
}
public_ipv6() {
  ip -6 -o addr show scope global 2>/dev/null | awk '{ print $4 }' | grep -qvi '^f[cd]' &&
    ip -6 route show default 2>/dev/null | grep -q '^default'
}`;

/** Prepares the server: the requirements first, before anything changes. */
const PREPARE = `${APT_FUNCTIONS}
${MAILCOW_FUNCTIONS}
${MAILCOW_REQUIREMENTS}
${IPV6_FUNCTIONS}
lock
found=$({ problems; docker_problem; } | tr '|\\n' ' ;')
[ -z "$found" ] ||
  fail "the server no longer has what mailcow needs ($found). Nothing was changed. Run the command again to see what to do"
install -d -m 0700 "$(dirname "$LOG")"
missing=''
for package in $PACKAGES; do is_installed "$package" || missing="$missing $package"; done
if [ -n "$missing" ]; then
  apt_get update
  apt_get install --no-install-recommends $missing
fi
if [ "$CREATED" = true ]; then
  mb=$(awk '/^SwapTotal:/ { print int($2 / 1024) }' /proc/meminfo)
  if [ "$mb" -lt "$NEED_SWAP_MB" ]; then
    if [ ! -e /swapfile ]; then
      rm -f /swapfile.opscrew
      (umask 077 && dd if=/dev/zero of=/swapfile.opscrew bs=1M count=1024 2>/dev/null)
      chmod 600 /swapfile.opscrew
      mkswap /swapfile.opscrew >/dev/null
      mv /swapfile.opscrew /swapfile
    fi
    swapon /swapfile
    grep -q '^/swapfile ' /etc/fstab || printf '/swapfile none swap sw 0 0\\n' >> /etc/fstab
  fi
  if command -v ufw >/dev/null 2>&1; then ufw --force disable >/dev/null; fi
fi
# mailcow's installer restarts Docker for this setting unless it is there; Docker 28 needs no
# restart for mailcow's own network.
config=/etc/docker/daemon.json
if host_ipv6 && ! grep -Eqs '"ipv6"[[:space:]]*:[[:space:]]*true' "$config"; then
  install -d -m 0755 "$(dirname "$config")"
  next=$(mktemp "$(dirname "$config")/.opscrew.XXXXXX")
  if [ -s "$config" ]; then jq '.ipv6 = true' "$config" > "$next"; else printf '{\\n  "ipv6": true\\n}\\n' > "$next"; fi
  if ! dockerd --validate --config-file "$next" >/dev/null 2>&1; then
    rm -f "$next"
    fail "Docker does not accept its settings in $config with IPv6 on, so OpsCrew left them as they were. Check that file"
  fi
  chmod 644 "$next"
  mv -f "$next" "$config"
fi`;

/** Installs mailcow with every port on loopback, or puts an unfinished install back there. */
const INSTALL = `${FUNCTIONS}
${IPV6_FUNCTIONS}
lock
IFS= read -r db || db=''
IFS= read -r db_root || db_root=''
IFS= read -r redis || redis=''
IFS= read -r api_key || api_key=''
install -d -m 0700 "$(dirname "$LOG")"
touch "$LOG"
chmod 600 "$LOG"
quiet() { "$@" >>"$LOG" 2>&1 </dev/null; }
if [ ! -e "$MAILCOW_DIR" ]; then
  [ -n "$db" ] && [ -n "$db_root" ] && [ -n "$redis" ] && [ -n "$api_key" ] ||
    fail "OpsCrew sent no passwords for mailcow's database, so it installed nothing."
  rm -rf "$WORK_DIR"
  install -d -m 0700 "$WORK_DIR"
  code="$WORK_DIR/mailcow-dockerized"
  GIT_TERMINAL_PROMPT=0
  export GIT_TERMINAL_PROMPT
  quiet git clone --no-checkout "$URL" "$code" ||
    fail "OpsCrew could not download mailcow from GitHub. Check the server's connection. See $LOG."
  # Before anything of it runs: the tag must name the commit OpsCrew was tested with.
  [ "$(git -C "$code" rev-parse "refs/tags/$TAG^{commit}" 2>/dev/null)" = "$COMMIT" ] ||
    fail "mailcow's release $TAG is not the commit OpsCrew was tested with, so nothing of it was run. Update OpsCrew."
  quiet git -C "$code" checkout -B master "$COMMIT" &&
    quiet git -C "$code" branch --set-upstream-to=origin/master master &&
    [ "$(git -C "$code" rev-parse HEAD)" = "$COMMIT" ] && [ -z "$(git -C "$code" status --porcelain)" ] ||
    fail "The downloaded mailcow is not the release OpsCrew was tested with, so nothing of it was run."
  # Its questions are answered by these; an answer it still asks for is empty. The passwords are in
  # its environment, never in an argument.
  (
    MAILCOW_HOSTNAME=$HOST MAILCOW_TZ=$TIMEZONE SKIP_CLAMD=n
    MAILCOW_DBPASS=$db MAILCOW_DBROOT=$db_root MAILCOW_REDISPASS=$redis
    export MAILCOW_HOSTNAME MAILCOW_TZ SKIP_CLAMD MAILCOW_DBPASS MAILCOW_DBROOT MAILCOW_REDISPASS
    cd "$code" && quiet bash ./generate_config.sh --dev
  ) || fail "mailcow's installer stopped. See $LOG."
  (
    MAILCOW_DIR=$code
    [ "$(conf_value MAILCOW_HOSTNAME)" = "$HOST" ] && [ "$(conf_value DBPASS)" = "$db" ] &&
      [ "$(conf_value DBROOT)" = "$db_root" ] && [ "$(conf_value REDISPASS)" = "$redis" ] &&
      [ "$(conf_value COMPOSE_PROJECT_NAME)" = "$PROJECT" ]
  ) || fail "mailcow's installer did not write the settings OpsCrew gave it, so OpsCrew did not start it. See $LOG."
  API_KEY_LINE=$api_key
  set_conf closed "$code/mailcow.conf"
  # Its installer names only a commit when it keeps the branch as it is; its own page shows this.
  sed -i "s/^  \\\\\\$MAILCOW_GIT_VERSION=.*/  \\\\\\$MAILCOW_GIT_VERSION=\\"$TAG\\";/" "$code/data/web/inc/app_info.inc.php"
  install -d -m 0700 "$STATE_DIR"
  mark app "$APP"
  mv "$code" "$MAILCOW_DIR"
  rm -rf "$WORK_DIR"
fi
is_ours || fail "$MAILCOW_DIR holds a mailcow OpsCrew did not install, so OpsCrew does not change it."
! marked restoring || fail "A restore of mailcow stopped halfway. Finish it with opscrew restore first."
if ! marked installed; then
  [ "$(git -C "$MAILCOW_DIR" rev-parse HEAD)" = "$COMMIT" ] &&
    git -C "$MAILCOW_DIR" diff --quiet HEAD -- docker-compose.yml generate_config.sh _modules helper-scripts ||
    fail "The mailcow in $MAILCOW_DIR is not the release OpsCrew was tested with, so OpsCrew did not start it."
fi
# Whatever state an earlier run left: the ports are on the server itself before mailcow starts.
API_KEY_LINE=$api_key
set_conf closed
if [ "$(conf_value ENABLE_IPV6)" != true ] && public_ipv6; then
  fail "The server has a public IPv6 address and mailcow's IPv6 is off. That could let anyone send mail through it, so OpsCrew did not start it. Set ENABLE_IPV6=true in $MAILCOW_DIR/mailcow.conf, or turn the server's IPv6 off."
fi
tries=0
until compose pull; do
  tries=$((tries + 1))
  [ "$tries" -lt 3 ] || fail "OpsCrew could not download mailcow's containers. Check the server's connection and free disk. See $LOG."
  sleep 10
done
started=yes
compose up -d --remove-orphans || started=no
if ! ports_closed; then
  compose down || true
  fail "Docker published a port of mailcow to the internet before its admin password was replaced, so OpsCrew stopped mailcow. See $LOG."
fi
[ "$started" = yes ] || fail "mailcow's containers did not start. Its ports are only on the server itself. See $LOG."
wait_ready || fail "mailcow did not answer in time. Its ports are only on the server itself. See $LOG and its containers' logs."
mark installed "$COMMIT"`;

/** Replaces the published admin password and confirms it, then sets up the mail domain. */
const ADMIN = `${FUNCTIONS}
${DOMAIN_FUNCTIONS}
lock
IFS= read -r password || password=''
is_ours && marked installed || fail "mailcow is not installed yet."
# The word of an earlier run is not enough: mailcow must refuse the published password now.
if marked secured; then
  case "$(login "$PUBLISHED")" in
    refused) ;;
    accepted) rm -f "$STATE_DIR/secured" ;;
    *) fail "mailcow did not answer clearly whether its published admin password still works. OpsCrew changed nothing." ;;
  esac
fi
if ! marked secured; then
  close_ports
  wait_ready || fail "mailcow did not answer in time. Its ports are only on the server itself. See $LOG."
  case "$(login "$PUBLISHED")" in
    # Someone replaced it already: OpsCrew before it was stopped, or the user in mailcow, whose
    # password is never set back.
    refused) set_password=no ;;
    accepted) set_password=yes ;;
    *) fail "mailcow did not answer clearly whether its published admin password still works. Its ports are only on the server itself." ;;
  esac
  if [ "$set_password" = yes ]; then
    [ -n "$password" ] ||
      fail "OpsCrew has no new admin password for mailcow. Its ports are only on the server itself."
    answer=$(api POST edit/admin '{\\"items\\":[\\"admin\\"],\\"attr\\":{\\"active\\":\\"1\\",\\"password\\":\\"'"$password"'\\",\\"password2\\":\\"'"$password"'\\"}}') || answer=''
    answers admin_modified ||
      fail "mailcow did not accept a new admin password. Its ports are only on the server itself."
    [ "$(login "$password")" = accepted ] ||
      fail "OpsCrew could not log in to mailcow with the new admin password. Its ports are only on the server itself."
  fi
  [ "$(login "$PUBLISHED")" = refused ] ||
    fail "mailcow did not clearly refuse its published admin password. Its ports are only on the server itself."
  mark secured
fi
if ! domain_ready; then
  case "$(flat "$(api GET "get/domain/$DOMAIN")")" in
    *"\\"domain_name\\":\\"$DOMAIN\\""*)
      answer=$(api POST add/dkim '{\\"domains\\":\\"'"$DOMAIN"'\\",\\"dkim_selector\\":\\"dkim\\",\\"key_size\\":\\"2048\\"}') || answer=''
      answers dkim_added ;;
    *)
      answer=$(api POST add/domain '{\\"domain\\":\\"'"$DOMAIN"'\\",\\"active\\":\\"1\\",\\"dkim_selector\\":\\"dkim\\",\\"key_size\\":\\"2048\\",\\"restart_sogo\\":\\"1\\"}') || answer=''
      answers domain_added ;;
  esac || fail "The admin password is replaced, but mailcow did not set up the mail domain $DOMAIN."
  domain_ready || fail "The admin password is replaced, but mailcow has no DKIM key for $DOMAIN."
fi`;

/** Publishes the ports, only while the published password is refused. */
const OPEN = `${FUNCTIONS}
lock
! marked restoring || fail "A restore of mailcow stopped halfway, so its ports stay on the server itself. Finish it with opscrew restore first."
is_ours && marked installed && marked secured ||
  fail "mailcow's published admin password is not replaced yet, so its ports stay on the server itself."
refuses() {
  case "$(login "$PUBLISHED")" in
    refused) return 0 ;;
    accepted)
      rm -f "$STATE_DIR/secured"
      close_ports
      fail "mailcow's published admin password works again, so OpsCrew put its ports back on the server itself." ;;
  esac
  return 1
}
refuses || fail "mailcow did not answer clearly whether its published admin password still works, so OpsCrew did not open its ports."
set_conf open
compose up -d ||
  fail "mailcow did not start again with its ports open; some may be open already. Its published admin password is replaced. See $LOG."
wait_ready || fail "mailcow's ports are opening, but its web page did not answer in time. Its published admin password is replaced. See $LOG."
if ! refuses; then
  close_ports
  fail "mailcow did not answer clearly about its published admin password after its ports opened, so OpsCrew put them back on the server itself."
fi
# A new certificate is asked for as soon as port 80 is reachable, not at the next hourly try.
compose restart acme-mailcow || true`;

const REMOVE_CHECK = `${MAILCOW_FUNCTIONS}
containers=$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" 2>/dev/null) || containers=''
if [ -z "$containers" ]; then
  if [ "$PURGE" != true ] || { [ ! -e "$MAILCOW_DIR" ] && [ ! -e "$STATE_DIR" ]; }; then echo state=in-place; exit 0; fi
fi
echo state=change`;

const REMOVE = `${FUNCTIONS}
lock
if [ -e "$MAILCOW_DIR" ]; then
  is_ours || fail "$MAILCOW_DIR holds a mailcow OpsCrew did not install for \\"$APP\\", so OpsCrew does not remove it."
  install -d -m 0700 "$(dirname "$LOG")"
  if [ "$PURGE" = true ]; then
    compose down -v --remove-orphans || fail "OpsCrew could not stop mailcow and delete its data. See $LOG."
  else
    set_conf closed
    compose down --remove-orphans || fail "OpsCrew could not stop mailcow. See $LOG."
  fi
fi
[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT")" ] ||
  fail "Containers of mailcow are still there. Remove them (docker ps -a), then run the command again."
if [ "$PURGE" = true ]; then
  [ -z "$(docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT")" ] ||
    fail "Volumes of mailcow are still there. Remove them (docker volume ls), then run the command again."
  rm -rf --one-file-system "$MAILCOW_DIR" "$WORK_DIR" ||
    fail "Could not delete all of $MAILCOW_DIR: a disk is mounted in it. Unmount it, then run the command again."
  rm -rf "$STATE_DIR"
fi`;

/** The fixed scripts of a mailcow step. They always run as root. */
export function mailcowStepScripts(step: HostStep): StepScripts {
  if (step.params.remove === true) {
    const parsed = RemoveParamsSchema.safeParse(step.params);
    if (!parsed.success || step.id !== "mailcow-install") throw invalidStep(step.id);
    const params = scriptParams(parsed.data.app, "", { PURGE: parsed.data.purgeData === true });
    return {
      check: buildScript("mailcow.remove.check", params, REMOVE_CHECK),
      apply: buildScript("mailcow.remove.apply", params, REMOVE),
      verify: buildScript(
        "mailcow.remove.verify",
        params,
        `[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT")" ]`,
      ),
      doing: "removing mailcow",
      timeoutMs: 15 * MINUTE,
    };
  }
  if (step.id === "mailcow-install") {
    const parsed = InstallParamsSchema.safeParse(step.params);
    if (!parsed.success) throw invalidStep(step.id);
    const { app, hostname, timezone, url, tag, commit, created } = parsed.data;
    const params = scriptParams(app, hostname, {
      TIMEZONE: timezone,
      URL: url,
      TAG: tag,
      COMMIT: commit,
    });
    return {
      check: buildScript(
        "mailcow.install.check",
        params,
        `${FUNCTIONS}
if is_ours && marked installed && [ -f "$MAILCOW_DIR/mailcow.conf" ] && [ "$(conf_value MAILCOW_HOSTNAME)" = "$HOST" ] && running; then
  echo state=in-place
else
  echo state=change
fi`,
      ),
      preApply: buildScript(
        "mailcow.install.prepare",
        { ...params, ...needParams(created), PACKAGES },
        PREPARE,
      ),
      apply: buildScript("mailcow.install.apply", params, INSTALL),
      verify: buildScript(
        "mailcow.install.verify",
        params,
        `${FUNCTIONS}
is_ours && marked installed && running || fail "mailcow is not running." 5
ports_closed || fail "a port of mailcow is open before its admin password was replaced." 5`,
      ),
      secrets: {
        names: [
          "mailcowDbPassword",
          "mailcowDbRootPassword",
          "mailcowRedisPassword",
          "mailcowApiKey",
        ],
        required: true,
      },
      doing: "installing mailcow",
      timeoutMs: 60 * MINUTE,
    };
  }
  if (step.id !== "mailcow-admin" && step.id !== "mailcow-open") throw invalidStep(step.id);
  const parsed = StepParamsSchema.safeParse(step.params);
  if (!parsed.success) throw invalidStep(step.id);
  const { app, hostname, domain } = parsed.data;
  const params = scriptParams(app, hostname, { DOMAIN: domain, ASK_SECONDS: 25 });
  const long = { ...params, ASK_SECONDS: 60 };
  if (step.id === "mailcow-admin") {
    const done = `marked secured && [ "$(login "$PUBLISHED")" = refused ] && domain_ready`;
    return {
      check: buildScript(
        "mailcow.admin.check",
        params,
        `${FUNCTIONS}
${DOMAIN_FUNCTIONS}
if ${done}; then echo state=in-place; else echo state=change; fi`,
      ),
      apply: buildScript("mailcow.admin.apply", long, ADMIN),
      verify: buildScript(
        "mailcow.admin.verify",
        params,
        `${FUNCTIONS}
${DOMAIN_FUNCTIONS}
${done} || fail "mailcow's new admin password or its mail domain is not confirmed." 5`,
      ),
      // Absent when mailcow already has the password and this computer never had it.
      secrets: { names: ["mailcowAdminPassword"], required: false },
      doing: "replacing mailcow's published admin password",
      timeoutMs: 30 * MINUTE,
    };
  }
  const done = `marked secured && ports_open && [ "$(login "$PUBLISHED")" = refused ]`;
  return {
    check: buildScript(
      "mailcow.open.check",
      params,
      `${FUNCTIONS}
if ${done}; then echo state=in-place; else echo state=change; fi`,
    ),
    apply: buildScript("mailcow.open.apply", long, OPEN),
    verify: buildScript(
      "mailcow.open.verify",
      params,
      `${FUNCTIONS}
${done} || fail "mailcow's ports are not all open, or its published admin password is not clearly refused." 5`,
    ),
    doing: "opening mailcow's ports",
    timeoutMs: 30 * MINUTE,
  };
}
