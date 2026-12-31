/**
 * `opscrew logs` (US1, FR-1701–FR-1703): the app's lines on every target, newest last, read-only
 * through the access `status` already uses, each line masked by the redactor with the app's known
 * values registered first.
 */

import { type ContainerLogLine, sinceAfter } from "@opscrew/connector-portainer";
import { MAILCOW_DIR } from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import {
  createdCopies,
  type DeployPlan,
  isManagedCloudTarget,
  isServerlessProvider,
} from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import { hostingLogs } from "../hosting/logs";
import { gameServices } from "../provision/docker-first-password";
import { registerAppSecrets } from "../shared/app-secrets";
import { createdCopiesLeftOut } from "../shared/created-copies";
import { withHostKey } from "../shared/host-keys";
import { refuseMailServer } from "../shared/mail-server";
import { isCloudHost } from "../shared/managed-cloud";
import { hasExtraServers } from "../shared/servers";
import { cloudLogs } from "./cloud";
import { cloudflareLogs } from "./cloudflare";
import { parseSince } from "./commands";
import { readFailedLogs } from "./failed";
import { kubernetesLogs } from "./kubernetes";
import {
  addSplitLiterals,
  gameLineText,
  type LogLine,
  type LogRead,
  lineMasker,
  logRead,
  maskedLines,
} from "./lines";
import { defaultPart, logPart } from "./parts";
import { siteDeployRuns } from "./sites";
import { byTime, dockerLogs, journalLogs, type LogServices } from "./targets";

/** Options of {@link readLogs}: the command's flags, and fakes in tests. */
export interface LogOptions {
  /**
   * `--service`: the web process (`app`, the default), a worker, a cron job or a service by its
   * plan name, `cron`, or `edge`, the proxy in front of the app.
   */
  service?: string;
  /** `--since`: only lines of the last `30s`, `15m`, `2h` or `3d`. */
  since?: string;
  /** `--tail`: how many of the latest lines (default 200; with `failed`, every kept line). */
  tail?: number;
  /** `--follow`: then the new lines as they come, until `signal` aborts. */
  follow?: boolean;
  /** `--previous`: on Kubernetes targets, read logs of the previously terminated container instance. */
  previous?: boolean;
  /**
   * `--failed`: the lines the deploy kept of the last copy that failed its checks (FR-1910), of
   * the part that failed unless `service` names another. Not with `since` or `follow`.
   */
  failed?: boolean;
  /** Stops a follow (Ctrl-C). */
  signal?: AbortSignal;
  /** A server the user owns: `--host-key SHA256:…` for the first connection from this computer. */
  hostKey?: string;
  /**
   * The server's shell, the own server's fakes, Portainer's client and the poll's sleep, and
   * Cloudflare's clients (tests).
   */
  services?: LogServices;
}

/** Lines `logs` shows without `--tail`. */
const DEFAULT_TAIL = 200;

/** What every container keeps (10 MB × 3 files, `runtime/services.ts`). */
const KEPT = "Each deploy starts new containers, and each keeps up to 30 MB of logs.";

/** The first line: from when the lines are, and why older ones are gone. */
function firstLine(
  oldest: string | undefined,
  since: string | undefined,
  note?: string,
  kept = KEPT,
): string {
  const range =
    oldest !== undefined
      ? `The oldest line here is from ${formatUtc(oldest)}.`
      : since !== undefined
        ? `No lines in the last ${since}.`
        : "No lines yet.";
  return [range, kept, ...(note === undefined ? [] : [note])].join(" ");
}

/**
 * The app's log lines on the plan's target (FR-1701), after registering the app's known values
 * with the redactor (FR-1702). Read-only (FR-1703):
 * - **Servers:** `docker logs` over the access `status` uses, as `deploy` on a server OpsCrew
 *   created and through the pinned admin login on the user's own; a follow ends with ssh. A
 *   service placed on an extra server (feature 018) is read there, and the lines name the server.
 * - **Portainer:** its Docker API; a follow asks again every 2 seconds.
 * - **This computer:** Docker through the runner.
 * - **A server-rendered app on Cloudflare:** the Worker's requests from Workers Logs, and its live
 *   tail when following (`cloudflareLogs`).
 * - **GitHub Pages and a static site on Cloudflare:** no request logs; the last deploy runs.
 * - **AWS, Azure and Google Cloud:** the cloud's log store (`cloudLogs`); on an EC2 host of ours
 *   (`ec2-compose`), Docker as on a server.
 * - **A hosting account:** the agent's last lines, through the panel's files (`hostingLogs`).
 *
 * With `failed`, the lines the deploy kept of the last failed copy instead (`readFailedLogs`).
 *
 * Every read of containers is audited as `remote-exec`, and of a Worker as `provider-call`,
 * without an address. Errors (an unknown `--service`, a server that does not answer, a permission
 * Cloudflare refused) reject before any line.
 * @throws OpsCrewError `INVALID_INPUT` for a bad `--service`, `--since` or `--tail`.
 */
export async function readLogs(
  given: PhaseDeps,
  plan: DeployPlan,
  options: LogOptions = {},
): Promise<LogRead> {
  const deps = await withHostKey(given, options.hostKey);
  refuseMailServer(
    plan,
    "opscrew logs",
    "OpsCrew doesn't read mailcow's logs yet",
    `Read them in mailcow's admin pages, or on the server with \`cd ${MAILCOW_DIR} && docker compose logs --tail 200\`.`,
  );
  await registerAppSecrets(deps, plan);
  const tail = options.tail ?? DEFAULT_TAIL;
  if (!Number.isSafeInteger(tail) || tail <= 0) {
    throw new OpsCrewError("INVALID_INPUT", "--tail takes a positive whole number of lines.", {
      hint: `For example \`--tail 50\`. Without it, \`opscrew logs\` shows the last ${DEFAULT_TAIL}.`,
    });
  }
  if (plan.target.provider === "hosting") {
    return hostingLogs(deps, plan, { ...options, tail });
  }
  if (plan.target.provider === "kubernetes") {
    return kubernetesLogs(deps, plan, {
      tail,
      ...(options.service !== undefined ? { service: options.service } : {}),
      ...(options.previous === true || options.failed === true ? { previous: true } : {}),
      ...(options.follow === true ? { follow: true } : {}),
      ...(options.since !== undefined ? { since: options.since } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.services?.kubernetes !== undefined
        ? { kubernetes: options.services.kubernetes }
        : {}),
    });
  }
  // An EC2 host of ours keeps its logs in Docker, like any server.
  if (isManagedCloudTarget(plan.target) && !isCloudHost(plan)) {
    return cloudLogs(deps, plan, { ...options, tail });
  }
  if (options.failed === true) {
    return readFailedLogs(deps, plan, options);
  }
  const seconds = options.since === undefined ? undefined : parseSince(options.since);
  const { target } = plan;
  if (target.provider === "cloudflare-workers" && target.render === "ssr") {
    return cloudflareLogs(deps, plan, target, {
      service: options.service,
      sinceSeconds: seconds,
      tail,
      follow: options.follow,
      signal: options.signal,
      services: options.services,
    });
  }
  if (isServerlessProvider(target.provider)) {
    const site = await siteDeployRuns(deps, plan);
    return logRead(deps.redactor.redact(site.first), maskedLines(site.lines, deps.redactor.redact));
  }

  const part = logPart(plan, options.service ?? defaultPart(plan));
  const since =
    seconds === undefined
      ? undefined
      : String(Math.floor(deps.clock.now().getTime() / 1000) - seconds);
  const games = await gameServices(deps, plan);
  const line = (raw: ContainerLogLine): LogLine => ({
    time: raw.time,
    service: part.service,
    stream: raw.stream,
    text: gameLineText(games, part.service, raw.line),
  });
  const masked = (lines: readonly ContainerLogLine[]) =>
    maskedLines(lines.map(line), deps.redactor.redact);
  if (part.systemdUnit !== undefined) {
    const unit = part.systemdUnit;
    const place = await journalLogs(deps, plan, options);
    deps.reporter.step(`Reading the lines of ${part.what} ${place.where} (read-only)`);
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "read the app's systemd journal logs (read-only)",
      target: place.audit,
      decision: "allow",
      detail: `${part.service} (${unit})${options.follow === true ? ", following" : ""}`,
    });
    const past = (
      await place.read(unit, { tail, ...(since === undefined ? {} : { since }) })
    ).slice(-tail);
    const first = deps.redactor.redact(
      firstLine(
        past[0]?.time,
        options.since,
        undefined,
        `These lines are from the server's systemd journal for ${unit}.`,
      ),
    );
    if (options.follow !== true) return logRead(first, masked(past));
    const follow = async (push: (entry: LogLine) => void, signal: AbortSignal) => {
      const last = past.at(-1);
      const after = last === undefined ? since : sinceAfter(last.time);
      const lastTime = last?.time;
      const mask = lineMasker(deps.redactor.redact);
      await place.follow(
        unit,
        { tail, ...(after === undefined ? {} : { since: after }) },
        (raw) => {
          if (lastTime !== undefined && raw.time <= lastTime) return;
          push(mask(line(raw)));
        },
        signal,
      );
    };
    return logRead(first, masked(past), follow, options.signal);
  }
  const place = await dockerLogs(deps, plan, { ...options, server: part.server });
  deps.reporter.step(`Reading the lines of ${part.what} ${place.where} (read-only)`);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "read the app's logs (read-only)",
    target: place.audit,
    decision: "allow",
    detail: `${part.service}${options.follow === true ? ", following" : ""}`,
  });
  addSplitLiterals(deps.redactor);
  const containers = await place.containers(part);
  if (containers.length === 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `There is no container of ${part.what} ${place.where}, so it has no lines.`,
      { hint: "`opscrew status` shows what runs. A part starts with the app's next deploy." },
    );
  }
  const warnings = new Set<string>();
  const read = await Promise.all(
    containers.map(async (container) =>
      (
        await place.read(container, {
          tail,
          ...(since === undefined ? {} : { since }),
          onWarning: (warning) => warnings.add(deps.redactor.redact(warning)),
        })
      ).sort(byTime),
    ),
  );
  const past = read.flat().sort(byTime).slice(-tail);
  // With extra servers, the first line says which server the lines are from.
  const from = hasExtraServers(plan) ? [`These lines are from server ${part.server}.`] : [];
  const elsewhere = createdCopies(plan).some((copy) => copy.services.includes(part.service))
    ? createdCopiesLeftOut(plan, "These lines leave out")
    : undefined;
  const note = [...from, part.note, elsewhere, ...warnings]
    .filter((text) => text !== undefined)
    .join(" ");
  const first = deps.redactor.redact(
    firstLine(past[0]?.time, options.since, note === "" ? undefined : note, place.kept),
  );
  if (options.follow !== true) return logRead(first, masked(past));
  // Each container goes on after the last line read of it, so no line shows twice.
  const warned = new Set<string>(warnings);
  const onFollowWarning = (warning: string) => {
    const safe = deps.redactor.redact(warning);
    if (warned.has(safe)) return;
    warned.add(safe);
    deps.reporter.warn(safe);
  };
  const follow = async (push: (line: LogLine) => void, signal: AbortSignal) => {
    await Promise.all(
      containers.map((container, index) => {
        const initial = read[index];
        const last = initial?.at(-1);
        const after = last === undefined ? since : sinceAfter(last.time);
        const mask = lineMasker(deps.redactor.redact);
        return place.follow(
          container,
          {
            tail,
            ...(after === undefined ? {} : { since: after }),
            ...(since === undefined ? {} : { minSince: since }),
            ...(initial === undefined ? {} : { initial }),
            onWarning: onFollowWarning,
          },
          (raw) => push(mask(line(raw))),
          signal,
        );
      }),
    );
  };
  return logRead(first, masked(past), follow, options.signal);
}
