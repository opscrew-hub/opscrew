/**
 * Whether the app's old server is really gone (feature 105, plan 2.2): `retarget --server-lost app`
 * asks it before its first approval and right before it creates anything, and each later run once
 * more. Everything that answers refuses, and so does everything OpsCrew can't tell apart from the
 * old server: a living server called lost would mean two copies of the app and its data thrown
 * away. What is asked never goes through DNS alone, never changes anything, and never sends a login.
 * - **Over SSH:** the recorded host key answers at once for the server, also when its login fails.
 *   Another key is another machine at that address.
 * - **The app:** its certificate, its redirect or its health path at the server's own address.
 * - **Portainer:** whether it still lists the environment.
 *
 * Someone else's machine may have the address by now. What such a machine could have said is
 * "can't tell" too, and only there the user's own word counts (`--confirm-off app`), never against
 * the recorded host key or the app itself.
 */
import { BlockList, isIP, Socket } from "node:net";
import { checkServerIdentity, type TLSSocket, connect as tlsConnect } from "node:tls";
import { PortainerCertificateError } from "@opscrew/connector-portainer";
import {
  isUserFacingError,
  normalizeHostName,
  OpsCrewError,
  readTextIfExists,
} from "@opscrew/core";
import { isAccessLogin } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  type DeployTarget,
  requireWebProcess,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { requirePortainerToken } from "../provision/portainer";
import type { ServerAddress } from "../shared";
import { reasonOf } from "../shared/errors";
import { portainerClientFor } from "../shared/portainer-stacks";
import type { OwnServerConnection, PortainerConnection } from "../shared/server-record";
import { hostKeyFingerprint, keysFor, knownHostsName, scanHostKeys } from "../shared/wait";
import { balancerServes } from "./lost-balancer";
import type { RetargetServices } from "./types";

/** What a port says: a machine accepts, a machine refuses, or nothing answers at all. */
export type PortAnswer = "open" | "refused" | "silent";

/** One question to a web port, sent to `address` itself with the app's name on it. */
export interface WebQuestion {
  address: string;
  port: number;
  /** Over TLS (port 443); the certificate is read for its names only, never trusted. */
  tls: boolean;
  /** The app's domain, named to the server; none for an app without one. */
  domain?: string;
  path: string;
  timeoutMs: number;
}

/** What a web port said. Without a status it accepted the connection and answered no HTTP. */
export type WebAnswer =
  | { kind: "refused" | "silent" }
  | {
      kind: "answered";
      status?: number;
      location?: string;
      /** Its certificate names the app's domain. */
      certified?: boolean;
    };

/** How this computer asks a server that may be gone. Tests replace it with a fake. */
export interface LostProbe {
  port(host: string, port: number, timeoutMs: number): Promise<PortAnswer>;
  web(question: WebQuestion): Promise<WebAnswer>;
}

/** The old side as OpsCrew's local state knows it. */
export interface LostQuestion {
  deps: PhaseDeps;
  services: Pick<RetargetServices, "lostProbe" | "portainer" | "sleep">;
  plan: DeployPlan;
  target: DeployTarget;
  /** Its public address. */
  address?: ServerAddress | undefined;
  own?: OwnServerConnection | undefined;
  portainer?: PortainerConnection | undefined;
  /** The app's domain still leads to the old side: false once the new server took it over. */
  domain: boolean;
  /** How often it is asked before silence counts. */
  tries: number;
  /** `--confirm-off app`: the user says that a machine there OpsCrew can't place isn't theirs. */
  confirmedOff?: boolean;
  /**
   * Another server of the app than its own, by its name: only SSH is asked, as visitors never reach
   * it.
   */
  extra?: string;
}

export type LostAnswer =
  | { kind: "lost"; proof: "deleted" | "silent"; lines: string[] }
  /** It answers: it isn't lost. `how` is a sentence. */
  | { kind: "answers"; how: string; hint: string }
  /**
   * OpsCrew can't tell. `why` is a sentence. With `machine`, all of it was said by a machine that
   * may be someone else's, so {@link LostQuestion.confirmedOff} answers it.
   */
  | { kind: "unclear"; why: string; hint: string; machine?: true };

const TIMEOUT_MS = 10_000;
/** Between two tries: with the timeouts, three of them take about a minute. */
const PAUSE_MS = 20_000;

const RUN_AGAIN = "then run the same command again";
const GIVE_UP =
  "If it is your old server and you want to give it up, switch it off in your provider's console (its data stays on its disk) and run the same command again. If you want it back, start or repair it there, or restore your provider's backup of it: then this move isn't needed.";

const privateRanges = new BlockList();
for (const [net, prefix] of [
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
] as const) {
  privateRanges.addSubnet(net, prefix, "ipv4");
}
privateRanges.addSubnet("fc00::", 7, "ipv6");
privateRanges.addSubnet("fe80::", 10, "ipv6");

/** True for an address only a private network reaches, or a name only one can know. */
function isPrivateHost(host: string): boolean {
  const family = isIP(host);
  if (family !== 0) return privateRanges.check(host, family === 4 ? "ipv4" : "ipv6");
  return !host.includes(".") || /\.(?:local|lan|home|internal|ts\.net)$/i.test(host);
}

/** What one round of questions found at one address. */
type Finding =
  /** The old server, or the app, answers. */
  | { kind: "answers"; how: string }
  /** Another machine than the recorded one is at that address. */
  | { kind: "other"; line: string }
  | { kind: "silent"; line: string }
  | { kind: "unclear"; why: string; hint: string; machine?: true };

/** The recorded host keys of an SSH login: the pinned lines, and the fingerprint in its record. */
interface RecordedKeys {
  fingerprints: Set<string>;
  /** The key types pinned: only a key of one of these can be told apart from the server's. */
  types: Set<string>;
}

export async function recordedKeys(
  deps: Pick<PhaseDeps, "paths">,
  own: Pick<OwnServerConnection, "hostKey"> | undefined,
  hosts: readonly string[],
  port: number,
): Promise<RecordedKeys> {
  const text = (await readTextIfExists(deps.paths.files.knownHosts)) ?? "";
  const pinned = hosts
    .flatMap((host) => keysFor(text, knownHostsName(host, port)))
    .map((entry) => entry.split(" "));
  const fingerprints = pinned.map(([, key = ""]) => hostKeyFingerprint(key));
  const types = pinned.map(([type = ""]) => type);
  const recorded = own?.hostKey;
  if (recorded !== undefined && !fingerprints.includes(recorded)) {
    fingerprints.push(recorded);
    // OpsCrew records the Ed25519 key's fingerprint whenever a server has one.
    if (types.length === 0) types.push("ssh-ed25519");
  }
  return { fingerprints: new Set(fingerprints), types: new Set(types) };
}

async function askSsh(
  question: LostQuestion,
  probe: LostProbe,
  at: { host: string; port: number; words: string },
  recorded: RecordedKeys,
): Promise<Finding> {
  const { host, port, words } = at;
  const answer = await probe.port(host, port, TIMEOUT_MS);
  if (answer === "silent") return { kind: "silent", line: `SSH at ${words}: no answer.` };
  if (answer === "refused") {
    return {
      kind: "unclear",
      why: `A machine at ${words} refuses SSH connections, so something is running there.`,
      hint: GIVE_UP,
      machine: true,
    };
  }
  const { keys } = await scanHostKeys({ host, port, runner: question.deps.runner });
  if (keys.some((key) => recorded.fingerprints.has(key.fingerprint))) {
    return {
      kind: "answers",
      how: `It answers over SSH with the host key OpsCrew recorded for it, so it still exists, whether or not OpsCrew can log in.`,
    };
  }
  if (keys.some((key) => recorded.types.has(key.type))) {
    return {
      kind: "other",
      line: `SSH at ${words}: another machine answers there. Its host key is not the one OpsCrew recorded for your server.`,
    };
  }
  return {
    kind: "unclear",
    why:
      recorded.fingerprints.size === 0
        ? `A machine answers SSH at ${words}, and OpsCrew has no host key of your server on this computer to compare it with.`
        : `A machine answers SSH at ${words}, but OpsCrew could not read a host key it can compare with your server's.`,
    hint: `Run the command on the computer that set up the server, or try again in a few minutes. ${GIVE_UP}`,
    machine: true,
  };
}

/** What the app's web ports at `address` say. `replaced`: another machine is known to be there. */
async function askWeb(
  question: LostQuestion,
  probe: LostProbe,
  address: string,
  replaced: boolean,
): Promise<Finding> {
  const { plan } = question;
  const domain = plan.dns.domain;
  const path = requireWebProcess(plan, "the look for the old server").healthPath;
  const answers: { port: number; answer: WebAnswer }[] = [];
  for (const port of domain === undefined ? [80] : [443, 80]) {
    const answer = await probe.web({
      address,
      port,
      tls: port === 443,
      ...(domain !== undefined ? { domain } : {}),
      path,
      timeoutMs: TIMEOUT_MS,
    });
    answers.push({ port, answer });
  }
  for (const { port, answer } of answers) {
    if (answer.kind !== "answered") continue;
    const own =
      answer.certified === true ||
      (domain !== undefined && isHttpsOf(answer.location, domain)) ||
      // A machine's own start page answers `/` too, so that path alone says nothing.
      (path !== "/" && isSuccess(answer.status));
    if (own) {
      return {
        kind: "answers",
        how: `${plan.app.name} still answers at the old server's own address (port ${port}).`,
      };
    }
  }
  const ports = answers.map(({ port }) => port).join(" and ");
  const said = answers.filter(({ answer }) => answer.kind !== "silent");
  if (said.length === 0) {
    return {
      kind: "silent",
      line: `The app at the old server's address (port ${ports}): no answer.`,
    };
  }
  const list = said
    .map(({ port, answer }) => {
      if (answer.kind !== "answered") return `port ${port} refuses connections`;
      return answer.status === undefined
        ? `port ${port} accepts connections`
        : `port ${port} answers HTTP ${answer.status}`;
    })
    .join(", ");
  if (replaced) {
    return {
      kind: "other",
      line: `The app at that address: not there (${list}, from that other machine).`,
    };
  }
  return {
    kind: "unclear",
    why: `Something is running at the old server's address (${list}), and OpsCrew can't tell whether it is your old server.`,
    hint: GIVE_UP,
    machine: true,
  };
}

const isSuccess = (status: number | undefined): boolean =>
  status !== undefined && status >= 200 && status < 300;

/** True when a redirect leads to the app's own site over HTTPS. */
function isHttpsOf(location: string | undefined, domain: string): boolean {
  if (location === undefined || !URL.canParse(location)) return false;
  const url = new URL(location);
  return url.protocol === "https:" && [domain, `www.${domain}`].includes(url.hostname);
}

/** Cloudflare's answers for a server that doesn't answer it (522, 523, and 530 for its DNS). */
const NO_ORIGIN = new Set([522, 523, 530]);

/**
 * The app through its domain, where its server lets in nothing but the edge in front of it (or its
 * address isn't known here): only this shows whether it still serves. `replaced`: another machine is
 * known to be at its address, so a page that can't be the app's comes from that one.
 */
async function askDomain(
  question: LostQuestion,
  domain: string,
  replaced: boolean,
): Promise<Finding> {
  const { plan, deps } = question;
  const path = requireWebProcess(plan, "the look for the old server").healthPath;
  const down = `Take down whatever answers at ${domain}, for example a page that says you are offline, ${RUN_AGAIN}. ${GIVE_UP}`;
  let response: Response;
  try {
    response = await deps.fetch(`https://${domain}${path}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS * 3),
    });
  } catch {
    return { kind: "silent", line: `The app at ${domain}: no answer.` };
  }
  const { status } = response;
  // Access asks for the login before anything reaches the server behind it.
  if (isAccessLogin(response)) {
    const line = `The app at ${domain}: Cloudflare Access's login page answers, whether or not the server does.`;
    return replaced
      ? { kind: "silent", line }
      : {
          kind: "unclear",
          why: `Cloudflare Access's login page answers at ${domain} whether or not a server is behind it, so OpsCrew can't tell whether your old server still serves the app.`,
          hint: GIVE_UP,
          machine: true,
        };
  }
  if (NO_ORIGIN.has(status)) {
    return {
      kind: "silent",
      line: `The app at ${domain}: Cloudflare gets no answer from the server (HTTP ${status}).`,
    };
  }
  // A machine's own start page answers `/` too.
  if (replaced && (path === "/" || !isSuccess(status))) {
    return {
      kind: "other",
      line: `The app at ${domain}: not there (HTTP ${status}, from that other machine).`,
    };
  }
  // A page Cloudflare kept says nothing about the server behind it.
  if (isSuccess(status) && response.headers.get("cf-cache-status")?.toUpperCase() !== "HIT") {
    return { kind: "answers", how: `${plan.app.name} still answers at ${domain}.` };
  }
  return {
    kind: "unclear",
    why: `${domain} answers with HTTP ${status}, and OpsCrew can't tell whether your old server is behind it.`,
    hint: down,
    machine: true,
  };
}

/** True when the plan lets only some addresses reach the server's SSH: its silence proves less. */
const sshLimited = (plan: DeployPlan): boolean =>
  !plan.security.sshAllowedCidrs.includes("0.0.0.0/0");

/** Whether this computer's network lets a connection to `port` out at all. */
async function networkFinding(probe: LostProbe, port: 22 | 443): Promise<Finding | undefined> {
  if ((await probe.port("github.com", port, TIMEOUT_MS)) === "open") return undefined;
  const what = port === 22 ? "SSH" : "HTTPS";
  return {
    kind: "unclear",
    why: `Nothing answers, but github.com doesn't answer ${what} from this computer either, so the silence may be this computer's network.`,
    hint: `Check this computer's internet connection, or run the same command from a network that lets ${what} out (port ${port}).`,
  };
}

/** One round of questions to a server reached over SSH, at each address OpsCrew knows it by. */
async function askServer(question: LostQuestion, probe: LostProbe): Promise<Finding[]> {
  const { plan, own, address } = question;
  const port = own?.port ?? 22;
  const publicHosts = [address?.ipv4, own?.publicIpv4].filter((host) => host !== undefined);
  const login = own?.host;
  const hosts = new Map<string, string>();
  for (const host of publicHosts) hosts.set(normalizeHostName(host), "your old server's address");
  if (login !== undefined && !hosts.has(normalizeHostName(login))) {
    hosts.set(normalizeHostName(login), "the address you log in to it at");
  }
  const recorded = await recordedKeys(
    question.deps,
    own,
    [...publicHosts, ...(login ? [login] : [])],
    port,
  );
  const findings: Finding[] = [];
  for (const [host, words] of hosts) {
    const ssh = await askSsh(question, probe, { host, port, words }, recorded);
    findings.push(ssh);
    if (ssh.kind === "answers") return findings;
    if (
      question.extra === undefined &&
      publicHosts.some((each) => normalizeHostName(each) === host)
    ) {
      findings.push(await askWeb(question, probe, host, ssh.kind === "other"));
    }
  }
  if (plan.security.httpAllowedFrom === "edge") {
    const replaced = findings.some(({ kind }) => kind === "other");
    findings.push(...(await throughDomain(question, replaced)));
  }
  if (sshLimited(plan)) {
    findings.push({
      kind: "silent",
      line: "Your plan lets only some addresses reach SSH on that server, so its silence there says less than elsewhere.",
    });
  }
  if (login !== undefined && isPrivateHost(login)) {
    findings.push({
      kind: "silent",
      line: "You log in to that server on a private network: OpsCrew can't tell whether this computer is on it now.",
    });
  }
  if (!findings.some((finding) => finding.kind !== "silent")) {
    const network = await networkFinding(probe, 22);
    if (network !== undefined) findings.push(network);
  }
  return findings;
}

/** {@link askDomain} while the domain leads to the old side and no other server serves it too. */
async function throughDomain(question: LostQuestion, replaced = false): Promise<Finding[]> {
  const { plan } = question;
  const domain = plan.dns.domain;
  const copies = (plan.app.servers ?? []).some((server) => server !== APP_SERVER);
  // So does a provider's load balancer, whatever it still has behind it (126).
  if (!question.domain || domain === undefined || copies || balancerServes(plan)) return [];
  return [await askDomain(question, domain, replaced)];
}

/** One round of questions to the user's Portainer, then to the app at its host's address. */
async function askPortainer(
  question: LostQuestion,
  probe: LostProbe,
): Promise<{ findings: Finding[]; deleted: boolean }> {
  const { deps, portainer, target, services, address } = question;
  if (portainer === undefined || target.provider !== "portainer") {
    throw new OpsCrewError("INTERNAL", "The old side's Portainer isn't on record.", {
      hint: "This is a bug in OpsCrew; please report it.",
    });
  }
  const url = new URL(portainer.url);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = url.port !== "" ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  const answer = await probe.port(host, port, TIMEOUT_MS);
  const findings: Finding[] = [];
  let deleted = false;
  if (answer === "refused") {
    findings.push({
      kind: "unclear",
      why: "The machine your Portainer ran on refuses the connection, so it is running but Portainer isn't.",
      hint: `Start Portainer there, ${RUN_AGAIN}. ${GIVE_UP}`,
      machine: true,
    });
  } else if (answer === "silent") {
    findings.push({ kind: "silent", line: "Your Portainer: no answer." });
    if (isPrivateHost(host)) {
      findings.push({
        kind: "silent",
        line: "Your Portainer is on a private network: OpsCrew can't tell whether this computer is on it now.",
      });
    }
  } else {
    const token = requirePortainerToken(deps);
    try {
      const client = portainerClientFor(deps, {
        connection: portainer,
        token,
        client: services.portainer?.client,
      });
      const listed = (await client.listEnvironments()).some(
        (each) => each.id === target.environmentId,
      );
      if (listed) {
        findings.push({
          kind: "unclear",
          why: `Your Portainer answers and still lists the environment ${portainer.environmentName}.`,
          hint: `If that environment's machine is gone for good, remove the environment in Portainer (Environments), ${RUN_AGAIN}. If it is only switched off, start it: then this move isn't needed.`,
        });
      } else {
        deleted = true;
        findings.push({
          kind: "other",
          line: `Your Portainer answers, and the environment ${portainer.environmentName} is no longer in it.`,
        });
      }
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      findings.push({
        kind: "unclear",
        why: deps.redactor.redact(
          `Your Portainer answers, but OpsCrew could not read its environments: ${reasonOf(error)}`,
        ),
        hint: deps.redactor.redact(
          error.hint ?? "Check Portainer, and run the same command again.",
        ),
        // Another certificate than the pinned one may be another machine's Portainer.
        ...(error instanceof PortainerCertificateError ? { machine: true as const } : {}),
      });
    }
  }
  if (address !== undefined) findings.push(await askWeb(question, probe, address.ipv4, deleted));
  else findings.push(...(await throughDomain(question)));
  if (!findings.some((finding) => finding.kind !== "silent")) {
    const network = await networkFinding(probe, 443);
    if (network !== undefined) findings.push(network);
  }
  if (answer === "silent" && !(url.protocol === "https:" && port === 443)) {
    findings.push({
      kind: "silent",
      line: `OpsCrew can't tell whether this computer's network lets a connection to Portainer's port (${port}) out: open Portainer in your browser from here to make sure.`,
    });
  }
  return { findings, deleted };
}

/**
 * Asks the old side whether it still exists. Silence counts only after `tries` rounds; an answer
 * ends it at once. Reads only.
 */
export async function askOldSide(question: LostQuestion): Promise<LostAnswer> {
  const probe = question.services.lostProbe ?? defaultLostProbe;
  const sleep =
    question.services.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  // Every doubt of every round, by what it says: one that went away again is still a doubt.
  const doubts = new Map<string, Extract<Finding, { kind: "unclear" }>>();
  let lines: string[] = [];
  let deleted = false;
  for (let round = 0; round < question.tries; round++) {
    if (round > 0) await sleep(PAUSE_MS);
    const asked =
      question.target.provider === "portainer" && question.extra === undefined
        ? await askPortainer(question, probe)
        : { findings: await askServer(question, probe), deleted: false };
    const { findings } = asked;
    const answers = findings.find((finding) => finding.kind === "answers");
    if (answers?.kind === "answers") return { kind: "answers", how: answers.how, hint: NOT_LOST };
    for (const finding of findings) {
      if (finding.kind === "unclear") doubts.set(finding.why, finding);
    }
    deleted = asked.deleted;
    lines = findings.flatMap((finding) => ("line" in finding ? [finding.line] : []));
    // Another machine there, or an environment that is gone, says more than silence does.
    if (doubts.size === 0 && findings.some((finding) => finding.kind === "other")) break;
  }
  const said = [...doubts.values()];
  // What no machine there said comes first: the user's word doesn't help against it.
  const last = said.findLast((doubt) => doubt.machine !== true) ?? said.at(-1);
  if (last !== undefined && (last.machine !== true || question.confirmedOff !== true)) return last;
  return {
    kind: "lost",
    proof: deleted ? "deleted" : "silent",
    lines: [
      ...lines,
      ...said.map(
        ({ why }) =>
          `${why} You say it isn't your old server (--confirm-off ${question.extra ?? APP_SERVER}).`,
      ),
    ],
  };
}

/** What to do about an old server that answers. */
const NOT_LOST =
  "To move an app whose server still answers, run `opscrew retarget --to <target>` without --server-lost: it copies the data. When you can't log in any more, repair the login in your provider's console. If you really want to give the server up with its data, switch it off there first, then run the same command again.";

/** {@link LostProbe} over this computer's own network. */
export const defaultLostProbe: LostProbe = {
  port: (host, port, timeoutMs) =>
    new Promise((resolve) => {
      const socket = new Socket();
      const done = (answer: PortAnswer) => {
        socket.destroy();
        resolve(answer);
      };
      socket.setTimeout(timeoutMs);
      socket.once("connect", () => done("open"));
      socket.once("timeout", () => done("silent"));
      socket.on("error", (error: NodeJS.ErrnoException) =>
        done(error.code === "ECONNREFUSED" || error.code === "ECONNRESET" ? "refused" : "silent"),
      );
      socket.connect(port, host);
    }),
  async web(question) {
    const { address, port, timeoutMs } = question;
    const open = await defaultLostProbe.port(address, port, timeoutMs);
    return open === "open" ? readHead(question) : { kind: open };
  },
};

const MAX_HEAD_BYTES = 16_384;

/** Sends one `GET` and reads the answer's status and `Location`; it always counts as an answer. */
function readHead(question: WebQuestion): Promise<WebAnswer> {
  const { address, port, tls, domain, path, timeoutMs } = question;
  return new Promise((resolve) => {
    let head = "";
    let certified: boolean | undefined;
    // The certificate only says who answers. OpsCrew sends no secret and trusts nothing it reads,
    // so an expired one, or Cloudflare's origin certificate, still names the app's server.
    const socket: Socket | TLSSocket = tls
      ? tlsConnect({
          host: address,
          port,
          rejectUnauthorized: false,
          ...(domain !== undefined ? { servername: domain } : {}),
        })
      : new Socket().connect(port, address);
    const done = () => {
      clearTimeout(timer);
      socket.destroy();
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1];
      const location = /^location:[ \t]*(\S+)/im.exec(head)?.[1];
      resolve({
        kind: "answered",
        ...(status !== undefined ? { status: Number(status) } : {}),
        ...(location !== undefined ? { location } : {}),
        ...(certified !== undefined ? { certified } : {}),
      });
    };
    const timer = setTimeout(done, timeoutMs);
    socket.once(tls ? "secureConnect" : "connect", () => {
      if ("getPeerCertificate" in socket && domain !== undefined) {
        certified = checkServerIdentity(domain, socket.getPeerCertificate()) === undefined;
      }
      const host = domain ?? address;
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: opscrew\r\nConnection: close\r\n\r\n`,
      );
    });
    socket.on("data", (chunk: Buffer) => {
      head += chunk.toString("latin1");
      const end = head.indexOf("\r\n\r\n");
      if (end >= 0) head = head.slice(0, end);
      if (end >= 0 || head.length > MAX_HEAD_BYTES) done();
    });
    socket.on("error", done);
    socket.once("close", done);
  });
}
