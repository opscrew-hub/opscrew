/**
 * A move of an app behind a third-party edge (Bunny.net, Gcore, Fastly), or with its records at one
 * (#607). The app's names stay at the edge; its origin server goes from the old server to the new
 * one: through the infrastructure, or for an edge that shows a client certificate through its API,
 * each under a plan approved by its hash. Before that the new server's own proxy must answer as the
 * edge asks it, and after it a request through the domain must be shown to have reached the new
 * server.
 */
import { randomBytes } from "node:crypto";
import { COMPOSE_PROJECT_LABEL, COMPOSE_SERVICE_LABEL } from "@opscrew/connector-portainer";
import { OpsCrewError, orText, realSleep } from "@opscrew/core";
import { EDGE_PROVIDERS, edgeProvider } from "@opscrew/edge-providers";
import {
  APP_KAMAL_PROXY_SERVICE,
  appDir,
  lacksOriginCertificate,
  proxyingEdge,
  shellQuote,
  thirdPartyEdgeId,
  usesDns01OriginCertificate,
  usesOriginMtls,
  usesSelfSignedOriginCertificate,
  usesSharedOriginHeader,
} from "@opscrew/iac-templates";
import { type DeployPlan, requireWebProcess } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  certificateInstalled,
  originCertificateStep,
  requireTokenForNewServer,
} from "../provision/dnssrv-edge";
import { edgeOriginStep } from "../provision/edge-origin-step";
import { readEdgeOriginToken } from "../provision/edge-origin-token";
import { readOriginTlsValues } from "../provision/origin-tls";
import { pollUntil, readServerAddresses, updateServerAddresses } from "../shared";
import { discard, visit } from "../shared/access";
import { reasonOf } from "../shared/errors";
import { isLostMove } from "./lost";
import { sideServer } from "./network";
import { OldCompanionError } from "./old-companions";
import type { MoveServer } from "./removal";
import { AppClosedError } from "./server-ops";
import {
  auditMove,
  type MoveBase,
  type MoveSession,
  moveOf,
  saveMove,
  serverOf,
  stateOutputs,
  waitsOf,
} from "./session";
import { composeProject, moveSide, sideTarget, sideWords } from "./sides";
import { appliesNow, pendingStop } from "./steps";
import { ABORT_COMMAND, edgeName, FINISH_COMMAND, RUN_COMMAND } from "./texts";
import type { RetargetResult } from "./types";

const MINUTE = 60_000;

/** Why the new side of a move is not settled yet, and what to do about it. */
export interface Unsettled {
  problem: string;
  hint: string;
}

/** True when the move switches the origin server of a third-party edge. */
export const edgeMove = (plan: Pick<DeployPlan, "dns">): boolean =>
  proxyingEdge(plan) !== undefined;

/**
 * Stops before any change for an app with a third-party edge or DNS provider whose move OpsCrew
 * can't make: to or from the user's own server or Portainer (`to`: the new side, when known), to a
 * server that could never get the certificate its edge checks, and behind an edge whose origin
 * OpsCrew doesn't set.
 */
export function refuseEdgeMove(plan: DeployPlan, to: string | undefined): void {
  if (thirdPartyEdgeId(plan) === undefined) return;
  const { domain, provider } = plan.dns;
  const name = edgeName(plan);
  const sides = [plan.target.provider, ...(to === undefined ? [] : [to])];
  if (sides.some((side) => side === "own" || side === "portainer")) {
    const between =
      "only between servers it creates at a cloud provider, not to or from your own server or your Portainer yet. Nothing was changed.";
    // OpsCrew Managed DNS and records the user writes can follow the new server without the edge.
    const follows = provider === "dnssrv" || provider === "none";
    const direct =
      provider === "none" ? `, point ${domain} at your server at your DNS provider` : "";
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      edgeMove(plan)
        ? `Your app is behind ${name}, and in a move OpsCrew can switch ${name}'s origin server ${between}`
        : `The DNS records of ${domain} are at ${name}, and in a move OpsCrew can switch them ${between}`,
      {
        hint:
          edgeMove(plan) && follows
            ? `Remove dns.edge from opscrew/plan.yaml, set dns.proxied to false and security.httpAllowedFrom to "any", and run \`opscrew provision\` and the deploy${direct}; then move the app with \`${RUN_COMMAND}\`, and put ${name} back afterwards.`
            : "Keep the app on its server for now, and say in an issue that you need the move.",
      },
    );
  }
  if (lacksOriginCertificate(plan)) {
    const hosts = EDGE_PROVIDERS.filter(({ acmeDns01 }) => acmeDns01 !== undefined).map(
      ({ id, displayName }) => `${displayName} (dns.provider "${id}")`,
    );
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${name} connects to a server only when it has a publicly trusted certificate, and the new server could not get one for ${domain}: ${name} answers Let's Encrypt's HTTP check itself, and with dns.provider "none" OpsCrew can't write the domain's DNS. Nothing was changed.`,
      {
        hint: `Move the domain's DNS to ${orText([...hosts, 'OpsCrew Managed DNS (dns.provider "dnssrv")'])}, run \`opscrew provision\` and the deploy, then \`${RUN_COMMAND}\` again.`,
      },
    );
  }
  const edge = proxyingEdge(plan);
  if (
    edge !== undefined &&
    edgeProvider(edge).capabilities.originAuth === "mtls-client-cert" &&
    !usesOriginMtls(plan)
  ) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew sets ${name}'s origin server together with the certificate ${name} shows it, and security.httpAllowedFrom "any" has it show none, so OpsCrew can't switch it in a move. Nothing was changed.`,
      {
        hint: `Set security.httpAllowedFrom to "edge" in opscrew/plan.yaml, run \`opscrew provision\` and the deploy, then \`${RUN_COMMAND}\` again.`,
      },
    );
  }
}

/** Before a move is recorded: the secrets that the new server needs behind its edge. */
export async function requireEdgeSecrets(session: MoveSession): Promise<void> {
  const { deps, plan, command } = session;
  requireTokenForNewServer(deps, plan, edgeZone(session), command);
  await requireEdgeValues(session);
}

/**
 * Before a move is recorded, and again before the window stops the app, which may be on another
 * computer: the values the edge proves itself with, which the new server has to know.
 */
export async function requireEdgeValues({
  deps,
  plan,
}: Pick<MoveSession, "deps" | "plan">): Promise<void> {
  await originHeader({ deps, plan });
  if (!usesOriginMtls(plan)) return;
  const { ORIGIN_PULL_CERT: cert, ORIGIN_PULL_KEY: key } = await readOriginTlsValues(deps);
  if (cert !== undefined && key !== undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This computer doesn't have the client certificate ${edgeName(plan)} proves itself with, which the new server has to accept. Nothing was changed.`,
    { hint: elsewhere },
  );
}

/** What to do on a computer without the edge's secrets. */
const elsewhere = `Run \`${RUN_COMMAND}\` on the computer that provisioned the app (it keeps the value in OpsCrew's folder there).`;

/**
 * The secret header's value that the edge sends and both servers check, as provision made it; a
 * move never makes another. Undefined for an app without it.
 */
async function originHeader({
  deps,
  plan,
}: Pick<MoveSession, "deps" | "plan">): Promise<
  Awaited<ReturnType<typeof readEdgeOriginToken>> | undefined
> {
  if (!usesSharedOriginHeader(plan)) return undefined;
  const token = await readEdgeOriginToken(deps);
  if (token !== undefined) return token;
  const name = edgeName(plan);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This computer doesn't have the secret header ${name} proves itself with, which the new server has to know. Nothing was changed.`,
    { hint: elsewhere },
  );
}

/** {@link originHeader} for the deploy secrets of a side. */
export const edgeOriginSecret = originHeader;

function edgeZone({ thirdPartyEdge }: Pick<MoveSession, "thirdPartyEdge">) {
  const { dnsZoneId: id, dnsZoneName: name } = thirdPartyEdge ?? {};
  return id === undefined || name === undefined ? undefined : { id, name };
}

/**
 * Before the new server's certificate plan: the new server's address, when the token it gets could be
 * limited to addresses. Only in the terminal: no file, audit entry or approval has the address.
 */
function sayTokenAddress(session: MoveSession): void {
  const { deps, plan, servers } = session;
  const { provider } = plan.dns;
  if (provider === "dnssrv" || servers.next === undefined) return;
  const { displayName, acmeDns01 } = edgeProvider(provider);
  if (acmeDns01?.addressLimit === undefined) return;
  const { addressLimit, envVar } = acmeDns01;
  const { ipv4, ipv6 } = servers.next;
  const at = ipv6 === undefined ? ipv4 : `${ipv4} and ${ipv6}`;
  const old = isLostMove(session)
    ? "Then delete the old key."
    : `Keep the old key until \`${FINISH_COMMAND}\`: the old server still renews its certificate with it. After \`${ABORT_COMMAND}\` instead, set ${envVar} back to the old key and delete the new key.`;
  deps.reporter.warn(
    `The address of ${sideWords(plan.target, "new")} is ${at}. If you limited the key in ${envVar} to other addresses (${addressLimit} at ${displayName}), the server can't use it. Then don't approve the next plan: create another such key that allows this address, at ${acmeDns01.createUrl}, set ${envVar} to it and run \`${session.command}\` again. ${old}`,
  );
}

/**
 * Before the new server's deploy: the host plan with which it gets the certificate its edge checks,
 * through the domain's DNS. Undefined once it is there, or for an app without one.
 */
export async function newOriginCertificate(
  session: MoveSession,
): Promise<RetargetResult | undefined> {
  const { deps, plan, command } = session;
  if (!usesDns01OriginCertificate(plan)) return undefined;
  const server = await sideServer(session, "new");
  const input = {
    plan,
    zone: edgeZone(session),
    server: async () => server,
    command,
    phase: "retarget",
  } as const;
  if (!(await certificateInstalled(deps, plan, input.server))) sayTokenAddress(session);
  if (!deps.interactive) {
    const shown = await originCertificateStep(deps, { ...input, planOnly: true });
    if (
      shown?.plan.steps.some(({ state }) => state === "change") === true &&
      !appliesNow(session, shown.hash)
    ) {
      return pendingStop(session, shown.hash);
    }
  }
  await originCertificateStep(deps, input);
  return undefined;
}

/** Which server the edge sends visitors to, as this computer recorded it. */
export async function edgeOriginAt(
  session: Pick<MoveSession, "deps">,
): Promise<"old" | "switching" | "new" | undefined> {
  return (await readServerAddresses(session.deps.paths)).retarget?.edgeOrigin?.at;
}

/**
 * Records which server the edge sends visitors to: `switching` right before its origin is changed,
 * so a run that dies in between knows that it may be either.
 */
export async function recordEdgeOrigin(
  session: Pick<MoveSession, "deps" | "plan">,
  at: "old" | "switching" | "new",
): Promise<void> {
  if (!edgeMove(session.plan)) return;
  await updateServerAddresses(session.deps.paths, (current) => ({
    ...current,
    retarget: { ...current.retarget, edgeOrigin: { at } },
  }));
  if (at === "switching") return;
  await auditMove(session, {
    kind: "phase",
    action: "retarget edge origin",
    detail: `${edgeName(session.plan)}'s origin server is the ${at} one`,
  });
}

/** How a server's own proxy answered curl there: the status (`0` without one), and curl's exit. */
interface OwnAnswer {
  status: number;
  exit: number;
}

const succeeded = ({ status }: OwnAnswer): boolean => status >= 200 && status < 300;

/** What curl's exit codes mean where it reached no proxy at all. */
const NO_PROXY = new Set([6, 7, 28]);

/**
 * True when the proxy refused a request because it came without the client certificate. As the web
 * servers we ship do it (`client-certificate.docker.test.ts` in iac-templates, 2026-12-25): nginx
 * 1.30.6 answers HTTP 400; Caddy 2.11.9 and OpenLiteSpeed 1.9.6 end the connection after the TLS 1.3
 * handshake, curl's exit 56. A name without a certificate, or a port without TLS, is curl's exit 35.
 */
const refusedCertificate = ({ status, exit }: OwnAnswer): boolean =>
  exit === 56 || (exit === 0 && status === 400);

/** How long the new server's proxy may take to start and to load its certificate. */
const OWN_WAIT_MS = 2 * MINUTE;

/**
 * On the new server, before the edge's origin is switched to it: its proxy runs for this check
 * alone, so that no visitor writes there while the move can still be aborted, and must answer a
 * request to itself for the app's domain as the edge asks it. With the secret header the app
 * answers, over a certificate that is trusted where the edge checks it, and without the header the
 * proxy refuses. An edge that shows a client certificate can't be imitated without its key on the
 * server: there the proxy must refuse a request without one.
 */
export async function checkNewOrigin(session: MoveSession): Promise<void> {
  const { deps, plan } = session;
  const { domain } = plan.dns;
  if (!edgeMove(plan) || domain === undefined) return;
  const name = edgeName(plan);
  const fresh = sideWords(plan.target, "new");
  const side = moveSide(session, "new");
  const remote = await side.shell?.(session);
  if (remote === undefined) {
    throw new OpsCrewError("INTERNAL", `${fresh} has no shell for ${name}'s check.`, {
      hint: "This is a bug in OpsCrew; please report it.",
    });
  }
  const mtls = usesOriginMtls(plan);
  const token = await originHeader(session);
  const headerName =
    token === undefined
      ? undefined
      : edgeProvider(proxyingEdge(plan) ?? "").capabilities.originAuthHeader;
  const { healthPath } = requireWebProcess(plan, "the edge's check");
  // The edge checks the certificate itself unless it takes any: then so does curl.
  const anyCertificate = mtls || usesSelfSignedOriginCertificate(plan) ? " -k" : "";
  const ask = async (header: string | undefined): Promise<OwnAnswer> => {
    const command = [
      `curl -sS${anyCertificate} -o /dev/null --max-time 10 -w '%{http_code}'`,
      `--resolve ${shellQuote(`${domain}:443:127.0.0.1`)}`,
      ...(header === undefined ? [] : ["-H @-"]),
      `${shellQuote(`https://${domain}${healthPath}`)}; printf ' %s\\n' "$?"`,
    ].join(" ");
    const { stdout } = await remote.run(command, {
      timeoutMs: 30_000,
      ...(header === undefined ? {} : { input: `${header}\n` }),
    });
    const [, status = "0", exit = "1"] = /^(\d{3})? (\d+)$/m.exec(stdout.trimEnd()) ?? [];
    return { status: Number(status), exit: Number(exit) };
  };
  /** What is wrong with the proxy's answers; undefined when the edge would get through. */
  const problem = async (): Promise<string | undefined> => {
    if (mtls) {
      const bare = await ask(undefined);
      if (bare.exit === 127) return "it has no curl to check with";
      if (NO_PROXY.has(bare.exit)) return `its web server does not answer (curl: ${bare.exit})`;
      if (refusedCertificate(bare)) return undefined;
      // Any other status is an answer of what is behind the proxy: it let the request through.
      return bare.status > 0
        ? `it also answers a request without ${name}'s client certificate (HTTP ${bare.status})`
        : `its TLS doesn't work for ${domain} (curl: ${bare.exit})`;
    }
    const answer = await ask(
      token === undefined || headerName === undefined
        ? undefined
        : `${headerName}: ${token.current}`,
    );
    if (!succeeded(answer)) {
      if (answer.exit === 127) return "it has no curl to check with";
      if (answer.exit === 60) return "its certificate is not a publicly trusted one";
      return answer.status > 0
        ? `it answers a request as ${name} sends it with HTTP ${answer.status}`
        : `its web server does not answer (curl: ${answer.exit})`;
    }
    return token !== undefined && succeeded(await ask(undefined))
      ? `it also answers a request without ${name}'s secret header`
      : undefined;
  };
  deps.reporter.step(`Checking that ${fresh} answers as ${name} asks it`);
  let last: string | undefined;
  try {
    await side.startEdge(session);
    await auditMove(session, {
      kind: "remote-exec",
      action: "start edge",
      target: fresh,
      decision: "approved",
      detail: `for the check before ${name}'s origin is switched`,
    });
    const ready = await pollUntil(
      async () => {
        last = await problem();
        return last === undefined ? true : undefined;
      },
      { timeoutMs: OWN_WAIT_MS, intervalMs: 5000, ...waitsOf(session.services) },
    );
    if (ready === true) return;
  } finally {
    await side.stopEdge(session);
  }
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `${fresh} is not ready for ${name}: ${last ?? "it did not answer"}`,
    {
      hint: `See what its web server says there: \`cd /srv/edge && docker compose logs --tail 100\`.`,
    },
  );
}

/** Whether {@link edgeApiStep} changed the edge's origin, or with `planOnly` the plan's hash. */
interface EdgeApiOutcome {
  written: boolean;
  hash?: string;
}

/** The edge's origin server set to the `which` side through the edge's API, by its own plan. */
export async function edgeApiStep(
  session: MoveSession,
  which: MoveServer,
  options: { planOnly?: true; beforeWrite?: () => Promise<void> } = {},
): Promise<EdgeApiOutcome> {
  const { deps, plan, services } = session;
  const { domain } = plan.dns;
  const name = edgeName(plan);
  const words = sideWords(sideTarget(session, which), which);
  let written = false;
  const { hashes } = await edgeOriginStep(deps, {
    plan,
    edge: session.thirdPartyEdge,
    outputs: () => stateOutputs(session),
    address: serverOf(session, which),
    command: session.command,
    fetch: services.edgeFetch,
    ...(options.planOnly === true ? { planOnly: true } : {}),
    move: {
      title: `Point ${name}'s origin server at ${words}`,
      notes: [
        `This has ${name} send the visitors of ${domain} to ${words}. The domain's records stay as they are.`,
        ...(which === "new"
          ? [
              "Then OpsCrew checks that the app is served from there and keeps the old server's app stopped. After this the move can no longer be aborted.",
            ]
          : []),
      ],
      unchanged: `Nothing was changed on ${name}.`,
      beforeWrite: async () => {
        await options.beforeWrite?.();
        await recordEdgeOrigin(session, "switching");
        written = true;
      },
    },
  });
  if (options.planOnly !== true) {
    const before = await edgeOriginAt(session);
    if (written || before !== undefined || which === "new") await recordEdgeOrigin(session, which);
  }
  const hash = hashes.originMtlsPlanHash;
  return { written, ...(hash === undefined ? {} : { hash }) };
}

/** True when a request that calls itself `name` is in the log of the app's own proxy on a side. */
async function sawRequest(session: MoveSession, which: MoveServer, name: string): Promise<boolean> {
  try {
    const remote = await moveSide(session, which).shell?.(session);
    const said = await remote?.run(
      `cd ${appDir(session.plan)} && docker compose logs --no-log-prefix --since 10m ${APP_KAMAL_PROXY_SERVICE} 2> /dev/null | grep -c -F ${shellQuote(name)} || true`,
      { timeoutMs: MINUTE },
    );
    return Number(said?.stdout.trim()) > 0;
  } catch {
    return false;
  }
}

/** Whether the app's container runs on the old server; undefined when that can't be told. */
async function oldAppRuns(session: MoveSession): Promise<boolean | undefined> {
  const old = moveSide(session, "old");
  try {
    const docker = await old.docker(session);
    try {
      const found = await docker.client.listContainers([
        `${COMPOSE_PROJECT_LABEL}=${composeProject(old, session.plan)}`,
        `${COMPOSE_SERVICE_LABEL}=app`,
      ]);
      return found.some(({ state }) => !["created", "exited", "dead"].includes(state));
    } finally {
      await docker.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * True when the app answers `url` through its domain, not Cloudflare Access's login page in its
 * place; `name` is what the request calls itself.
 */
async function answers({ deps }: MoveSession, url: string, name: string): Promise<boolean> {
  try {
    const { response, login } = await visit(deps.fetch, url, {
      follow: true,
      timeoutMs: 15_000,
      headers: { "User-Agent": name, "X-Request-ID": name },
    });
    await discard(response);
    return login === undefined && response.ok;
  } catch {
    return false;
  }
}

/** Since when the old side's app is stopped for {@link proveEdge}'s check; undefined otherwise. */
export async function stoppedForCheck(deps: Pick<PhaseDeps, "paths">): Promise<string | undefined> {
  return (await readServerAddresses(deps.paths)).retarget?.edgeOrigin?.checking;
}

/** Marks that the old side's app is stopped for the check (`since`), or no longer. */
async function markCheck(
  { deps }: Pick<MoveSession, "deps">,
  since: string | undefined,
): Promise<void> {
  await updateServerAddresses(deps.paths, (current) => {
    const { checking: _before, ...origin } = current.retarget?.edgeOrigin ?? { at: "new" as const };
    const edgeOrigin = { ...origin, ...(since === undefined ? {} : { checking: since }) };
    return { ...current, retarget: { ...current.retarget, edgeOrigin } };
  });
}

/** How the user starts the old side's app themselves. */
export const startOldByHand = (plan: DeployPlan, old: string): string =>
  `as deploy on ${old}, \`cd ${appDir(plan)} && docker compose up -d app\``;

/** Starts the old side's app that {@link proveEdge} stopped, then clears the mark; or why not. */
async function startOldAgain(session: MoveBase, detail: string): Promise<Unsettled | undefined> {
  const { plan } = session;
  const old = sideWords(moveOf(session).from.target, "old");
  session.deps.reporter.step(`Starting the app on ${old} again`);
  let said = detail;
  try {
    await moveSide(session, "old").startApp(session);
  } catch (error) {
    // Closed since then: `opscrew maintenance off` opens it.
    if (!(error instanceof AppClosedError)) {
      return {
        problem: `OpsCrew could not start the app on ${old} again, which it had stopped to see whether ${edgeName(plan)} still needs it (${reasonOf(error)}), so your visitors may get errors until it runs`,
        hint:
          error instanceof OldCompanionError
            ? `${error.hint}, then run \`${session.command}\` again: OpsCrew starts the app first.`
            : `Start it ${startOldByHand(plan, old)}, or run \`${session.command}\` again: OpsCrew starts it first.`,
      };
    }
    said = "it is closed for maintenance now";
  }
  await markCheck(session, undefined);
  await auditMove(session, {
    kind: "remote-exec",
    action: "start app",
    target: old,
    decision: "approved",
    detail: said,
  });
  return undefined;
}

/**
 * After a run that ended while the old side's app was stopped for {@link proveEdge}'s check: starts
 * it again before anything else, because the edge may still send visitors there. Undefined once it
 * runs, or with nothing to start.
 */
export async function startAfterCheck(session: MoveBase): Promise<Unsettled | undefined> {
  if ((await stoppedForCheck(session.deps)) === undefined) return undefined;
  session.deps.reporter.warn(
    `An earlier run stopped the app on ${sideWords(moveOf(session).from.target, "old")} for a check and didn't get to start it again. OpsCrew starts it first.`,
  );
  return startOldAgain(session, "an earlier run ended during the edge's check");
}

const requestName = () => `opscrew-move-${randomBytes(12).toString("hex")}`;

/** How many answers that neither server's log shows end the look at the logs. */
const UNSEEN = 3;

/**
 * After the switch, once the app answers at `url`: shows that the edge serves it from the new
 * server, since the old one may answer there just the same. A request with a name of its own is
 * looked for in the logs of the app's own proxy on both servers. When neither shows it, the edge
 * may not pass that name on: then the app must answer while the old server's is stopped, which an
 * app that still runs there is for this check (and started again if it was the one that answered).
 * With the old server deleted at its provider nothing else can answer. Undefined once it is shown.
 */
export async function proveEdge(session: MoveSession, url: string): Promise<Unsettled | undefined> {
  const { deps, plan } = session;
  const name = edgeName(plan);
  const { domain } = plan.dns;
  const move = moveOf(session);
  const fresh = sideWords(plan.target, "new");
  const old = sideWords(move.from.target, "old");
  const again = `run \`${session.command}\` again`;
  const lost = isLostMove(session);
  const asks = !lost && session.gaveUp === undefined;
  const proven = async (how: string): Promise<undefined> => {
    const at = deps.clock.now().toISOString();
    await updateServerAddresses(deps.paths, (current) => ({
      ...current,
      retarget: { ...current.retarget, edgeOrigin: { at: "new", proven: at } },
    }));
    await auditMove(session, {
      kind: "phase",
      action: "retarget edge serves from the new side",
      detail: how,
    });
    deps.reporter.info(`${name} serves ${domain} from ${fresh}.`);
    return undefined;
  };
  const stillOld: Unsettled = {
    problem: `${name} still sends visitors to ${old}`,
    hint: `${name} may take a few minutes to use its new origin server everywhere. Wait, then ${again}.`,
  };

  deps.reporter.step(`Checking that ${name} serves ${domain} from ${fresh} (up to 5 minutes)`);
  const waits = waitsOf(session.services);
  let unseen = 0;
  let atOld = false;
  const found = await pollUntil(
    async () => {
      const request = requestName();
      if (!(await answers(session, url, request))) return undefined;
      // Docker hands the line on in a moment.
      await (waits.sleep ?? realSleep)(1000);
      if (await sawRequest(session, "new", request)) return "seen";
      atOld = asks && (await sawRequest(session, "old", request));
      unseen = atOld ? 0 : unseen + 1;
      return unseen >= UNSEEN ? "unseen" : undefined;
    },
    { timeoutMs: 5 * MINUTE, intervalMs: 10_000, ...waits },
  );
  if (found === "seen") return proven("a request through the domain is in the new side's log");
  if (found === undefined) {
    return atOld
      ? stillOld
      : {
          problem: `the app did not answer steadily at ${url} within 5 minutes, so OpsCrew can't tell which server ${name} sends visitors to`,
          hint: `Open ${url} in a browser, then ${again}.`,
        };
  }

  // Neither log has it: what else could have answered?
  if (!asks) {
    const { edgeOrigin } = (await readServerAddresses(deps.paths)).retarget ?? {};
    if ((lost ? move.lost?.proof : session.gaveUp?.proof) === "deleted") {
      return proven("the old server is deleted at its provider");
    }
    if (edgeOrigin?.proven !== undefined) return proven("as shown before the old server was lost");
    return {
      problem: `the app answers, but its requests aren't in the log on ${fresh}, so OpsCrew can't tell whether ${name} serves it from there or from ${old}, which may still run`,
      hint: `Switch ${old} off or delete it at its provider, or look at the origin server in ${name}'s dashboard, then ${again}.`,
    };
  }
  const runs = await oldAppRuns(session);
  if (runs === undefined) {
    return {
      problem: `the app's requests aren't in the log on ${fresh}, and ${old} doesn't say whether the app still runs there, so OpsCrew can't tell which one ${name} serves it from`,
      hint: `Check that ${old} is on and answers, then ${again}.`,
    };
  }
  if (runs && move.oldAppStoppedAt !== undefined) {
    return {
      problem: `the app on ${old} runs again although the move stopped it, so OpsCrew can't tell which server ${name} serves it from`,
      hint: `Stop it there as deploy (\`cd ${appDir(plan)} && docker compose stop app\`), then ${again}.`,
    };
  }
  let stopped: string | undefined;
  if (runs) {
    deps.reporter.step(`Stopping the app on ${old}, to see that ${name} doesn't need it`);
    // Marked first: a run that dies before the check ends has the next one start the app again.
    stopped = deps.clock.now().toISOString();
    await markCheck(session, stopped);
    try {
      await moveSide(session, "old").stopApp(session);
    } catch (error) {
      // Part of it may have stopped.
      const offline = await startOldAgain(session, "it could not be stopped for the edge's check");
      return {
        problem: `OpsCrew could not stop the app on ${old} (${reasonOf(error)}), so it can't tell which server ${name} serves it from${offline === undefined ? "" : `; and ${offline.problem}`}`,
        hint: offline?.hint ?? `Check that ${old} is on and answers, then ${again}.`,
      };
    }
    await auditMove(session, {
      kind: "remote-exec",
      action: "stop app",
      target: old,
      decision: "approved",
    });
  }
  const without = await pollUntil(
    async () => ((await answers(session, url, requestName())) ? true : undefined),
    { timeoutMs: MINUTE / 2, intervalMs: 5000, ...waits },
  );
  if (without === true) {
    await proven("the app answers while the old side's is stopped");
    if (stopped !== undefined) {
      await saveMove(session, { ...moveOf(session), oldAppStoppedAt: stopped });
    }
    return undefined;
  }
  if (!runs) return stillOld;
  const offline = await startOldAgain(session, `${name} still used it`);
  return offline === undefined
    ? stillOld
    : { problem: `${stillOld.problem}, and ${offline.problem}`, hint: offline.hint };
}

/** What a stop after the switch says of the edge (`fresh`: the new side in words). */
export const edgeSwitchedNote = (plan: DeployPlan, fresh: string): string =>
  edgeMove(plan) ? `. ${edgeName(plan)} sends visitors to ${fresh} now` : "";
