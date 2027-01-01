import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { canonicalSshSource, isPublicAddress, MAX_SSH_SOURCES } from "@opscrew/connector-ssh-host";
import {
  listText,
  looksLikePrivateKey,
  normalizeHostName,
  OpsCrewError,
  type ProjectPaths,
} from "@opscrew/core";
import {
  AppKeySchema,
  appsOf,
  EnvironmentNameSchema,
  environmentsOf,
  type Question,
  type RepositoryApp,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { z } from "zod";
import { FIRST_APP, mayHaveFurtherApps } from "../apps/choice";
import { refusedBeforeChange } from "../previews/host";
import {
  type AdoptedServer,
  AdoptedServerSchema,
  type CreatedServer,
  CreatedServerSchema,
  deepDomainProblem,
  type FactsReference,
  gatewayInNetwork,
  knownHostsName,
  type OwnServerConnection,
  type OwnShares,
  readOwnServer,
  recordOwnServer,
  writeKnownHost,
} from "../shared";
import { ownServerKeyFile } from "../shared/own-server";
import { readFacts, SHARED_SERVER_SECRET } from "../shares/facts";
import { isOutsideRepository } from "../shares/outside-repository";
import { isFolderHere, isForeignPath } from "../shares/reference";
import {
  booleanAnswer,
  FIX_ANSWERS_HINT,
  type FollowUps,
  hasFollowUps,
  isBlank,
  portAnswer,
  withDefault,
} from "./follow-ups";
import type { InterviewAnswers } from "./questions";

/** The follow-ups for a server of the user's, reached with their own SSH login. */
const OWN_FIELDS = [
  "host",
  "home",
  "port",
  "user",
  "key",
  "reachable",
  "serve",
  "sshFrom",
  "swarm",
] as const;
/**
 * The follow-ups for a server another of the user's OpsCrew apps runs on (the first app), one
 * OpsCrew created for that app or one of the user's: its repository folder on this computer, its
 * app key (`.` for the repository's first app) and its environment.
 */
export const SHARES_FIELDS = ["shares", "shares-app", "shares-env"] as const;
/** The follow-up answers for a server the user already has (`server.<field>` in answers files). */
export const SERVER_FIELDS = [...OWN_FIELDS, ...SHARES_FIELDS] as const;
/** One follow-up answer for a server the user already has. */
export type ServerField = (typeof SERVER_FIELDS)[number];
/**
 * The follow-up answers for a new server OpsCrew creates on the user's own hardware, through a
 * provider whose servers are set up by host plans (ADR 0029, D15): its address with the network's
 * prefix (or `dhcp`), the gateway, the key OpsCrew logs in with and how the internet reaches it
 * (`server.<field>` in answers files, as for a server the user already has).
 */
export const CREATED_SERVER_FIELDS = [
  "address",
  "gateway",
  "home",
  "key",
  "reachable",
  "serve",
  "sshFrom",
] as const;
/** One follow-up answer for a new server OpsCrew creates on the user's own hardware. */
export type CreatedServerField = (typeof CREATED_SERVER_FIELDS)[number];
/**
 * The follow-up answers for a new server OpsCrew orders in a declared provider location and sets
 * up by host plans (OVHcloud VPS): only the SSH key OpsCrew logs in with and how the site is
 * served (no LAN address, gateway or home network).
 */
export const ORDERED_CREATED_SERVER_FIELDS = ["key", "serve"] as const;
/** One follow-up answer for a new server OpsCrew orders in a declared provider location. */
export type OrderedCreatedServerField = (typeof ORDERED_CREATED_SERVER_FIELDS)[number];
/**
 * The follow-up answers for a server the user ordered in its provider's portal, which OpsCrew
 * adopts and sets up by host plans (ADR 0029, D14 and D15): its id in the provider's panel, the key
 * of its root login and how it serves the site.
 */
export const ADOPTED_SERVER_FIELDS = ["id", "key", "serve"] as const;
/** One follow-up answer for a server OpsCrew adopts. */
export type AdoptedServerField = (typeof ADOPTED_SERVER_FIELDS)[number];
/**
 * The terminal's first question for a server the user already has: one of theirs, or the server
 * of another of their OpsCrew apps ({@link askServerQuestions}). Never an answer of its own: the
 * `server.shares` answers say the second.
 */
export const SERVER_KIND_ID = "server.kind";
/** Id of a follow-up question, for example `server.host`. */
export type ServerQuestionId =
  | `server.${ServerField | CreatedServerField | AdoptedServerField}`
  | typeof SERVER_KIND_ID;

/** A follow-up question for a server the user already has (same shape as a {@link Question}). */
export interface ServerQuestion extends Omit<Question, "id"> {
  id: ServerQuestionId;
}

/**
 * How OpsCrew reaches a server the user already has, as answered in the interview. Local only
 * (`.opscrew/server.json` → `own`): never in `opscrew/requirements.yaml`, the plan, pull requests
 * or commit messages. No password, passphrase or key material: the key is a path, or the SSH agent.
 */
export interface OwnServerAnswers {
  /** IP address or host name. */
  host: string;
  /** SSH port (22 by default). */
  port: number;
  /** The admin login: root or a user with passwordless sudo. */
  user: string;
  /** Absolute path to the private key; absent when `agent` is true. */
  keyPath?: string;
  /** Use the SSH agent. */
  agent: boolean;
  /**
   * True when the internet reaches the server directly; false means a Cloudflare Tunnel. Absent
   * for a server at home ({@link home}), which the router's forwards reach.
   */
  reachable?: boolean;
  /**
   * Present when the server is at home (`server.home yes`): it serves the site from the home's own
   * address, or through the tunnel.
   */
  home?: OwnServerHome;
  /**
   * How the site is served when the server is reachable and its domain is on Cloudflare: through
   * a Cloudflare Tunnel (recommended, the default), directly behind Cloudflare's proxy with
   * OpsCrew's web filter (`proxy`), or directly with DNS only. Without a Cloudflare domain only
   * `dns-only` applies.
   */
  serve: OwnServerServe;
  /** True when the server is an active Docker Swarm manager (`server.swarm yes`, ADR 0045). */
  swarm?: true;
}

/** The interview's answer to how the site is served (see {@link OwnServerAnswers.serve}). */
export type OwnServerServe = "tunnel" | "proxy" | "dns-only";

/** The answers about a server at home (see {@link OwnServerAnswers.home}). */
export interface OwnServerHome {
  /**
   * `server.sshFrom`: the addresses and networks that may reach SSH, in the form nft prints them;
   * absent leaves design's default (the home network and `fe80::/10`).
   */
  sshFrom?: string[];
}

const SERVE_VALUES = ["tunnel", "proxy", "dns-only"] as const;

/** A DNS name or a single host label; never starts with `-`, so `ssh` cannot read it as an option. */
const HOST_NAME =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$/;
const USER_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;
/** `/…`, `~/…`, `C:\…` or `C:/…`. */
const ABSOLUTE_PATH = /^(?:\/|~\/|[A-Za-z]:[\\/])[^\0\r\n]*$/;

/** A server's address: an IP address or a host name (never an `ssh` option). */
export const HostSchema = z.union([z.ipv4(), z.ipv6(), z.string().regex(HOST_NAME)]);

const OwnServerAnswersSchema = z
  .strictObject({
    host: HostSchema,
    port: z.int().min(1).max(65535),
    user: z.string().regex(USER_NAME),
    keyPath: z
      .string()
      .regex(ABSOLUTE_PATH)
      .refine((path) => !looksLikePrivateKey(path))
      .optional(),
    agent: z.boolean(),
    reachable: z.boolean().optional(),
    home: z
      .strictObject({
        sshFrom: z
          .array(z.string().refine((source) => canonicalSshSource(source) === source))
          .min(1)
          .max(MAX_SSH_SOURCES)
          .optional(),
      })
      .optional(),
    serve: z.enum(SERVE_VALUES),
    swarm: z.literal(true).optional(),
  })
  .refine((own) => own.agent !== (own.keyPath !== undefined))
  .refine((own) => (own.home === undefined) === (own.reachable !== undefined))
  .refine((own) => own.swarm !== true || own.home === undefined);

/** Keys that would hold a secret OpsCrew never takes. */
const SECRET_KEYS = /pass(word|phrase)?$|^secret$|^private_?key$/i;

const NEVER_A_PASSWORD =
  "OpsCrew never asks for or stores a password or passphrase: give the path to your SSH key, or `agent` to use the SSH agent (which also handles a key with a passphrase).";

/** Refuses answers whose keys would hold a password, passphrase or key (never echoing them). */
function refuseSecretAnswers(unknown: readonly string[]): void {
  const secret = unknown.filter((key) => SECRET_KEYS.test(key.replace(/^server\.?/, "")));
  if (secret.length > 0) {
    throw new OpsCrewError("INVALID_INPUT", `${secret.join(", ")}: ${NEVER_A_PASSWORD}`, {
      hint: "Remove it from the answers and give server.key instead.",
    });
  }
}

const PRIVATE_V4 = [
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
];

/**
 * Whether the internet can probably reach `host`, from the address alone: `false` for private,
 * loopback, link-local and carrier-grade NAT addresses and for local names (`.local`, `.lan`,
 * `.home.arpa`, `.internal`, a single label); `true` for any other IP address; `undefined` for a
 * public-looking host name (it may point anywhere).
 */
export function suggestReachable(host: string): boolean | undefined {
  const name = host
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
  if (z.ipv4().safeParse(name).success) return !PRIVATE_V4.some((range) => range.test(name));
  if (z.ipv6().safeParse(name).success) {
    return !(name === "::1" || /^f[cd]/.test(name) || /^fe[89ab]/.test(name));
  }
  const bare = name.replace(/\.$/, "");
  if (!bare.includes(".") || /\.(local|lan|home|internal|localdomain|home\.arpa)$/.test(bare)) {
    return false;
  }
  return undefined;
}

/** SSH's usual port. */
const SSH_PORT = 22;

/** Options of {@link buildServerQuestions} and {@link answersToOwnServer}. */
export interface OwnServerContext {
  /** The connection recorded earlier (`.opscrew/server.json` → `own`); pre-filled as defaults. */
  previous?: OwnServerConnection;
  /** Whether the internet reaches the server, as inspection suggests (wins over a guess). */
  suggestedReachable?: boolean;
  /**
   * Whether the app's domain is on Cloudflare (from the requirements answers). `false` leaves DNS
   * only as the way to serve the site; `undefined` offers every choice and design decides.
   */
  cloudflareDomain?: boolean;
  /**
   * The app's domain (from the requirements answers). Served through the tunnel or Cloudflare's
   * proxy it must be at most one level below its zone (Cloudflare's free certificate).
   */
  domain?: string;
  /**
   * The address typed in an earlier round of a terminal's questions ({@link askServerQuestions}):
   * `server.home`'s default is the one for it.
   */
  host?: string;
  /**
   * Whether the server is at home, as typed in an earlier round: the serving question's labels and
   * default follow it.
   */
  home?: boolean;
  /** The repository's root, which a relative `server.shares` folder is read from. */
  root?: string;
  /** The environment whose home folder (`HOME`, `USERPROFILE`) `~/` in `server.shares` starts at. */
  env?: Record<string, string | undefined>;
  /**
   * True when the app has no web process (`opscrew/declared.yaml` sets `app.healthCheck`, or
   * detection says `appKind: "worker"`): omits the `server.serve` question and defaults `serve`
   * to `dns-only` (FR-6813).
   */
  noWeb?: boolean;
}

/**
 * What the access defaults read of an earlier record: its address (unknown for a new server that
 * takes its address by DHCP) and how the internet reached it.
 */
type AccessPrevious = Pick<OwnServerConnection, "home" | "reachable" | "serve" | "publicIpv4"> & {
  host?: string;
};

/** The context of the access answers (home, reachability, serving), for any server of the user's. */
interface AccessContext extends Omit<OwnServerContext, "previous"> {
  previous?: AccessPrevious;
}

/**
 * `context` for a server of the user's own: a record of another app's server (`own.shares`)
 * pre-fills nothing, since its login is that app's `deploy`.
 */
function ownContext(context: OwnServerContext): OwnServerContext {
  if (context.previous?.shares === undefined) return context;
  const { previous: _shared, ...rest } = context;
  return rest;
}

/**
 * The serving answer when none is given: DNS only without Cloudflare; else the earlier one (for a
 * server at home only when it was at home then too); else Cloudflare's proxy at home and the
 * tunnel elsewhere.
 */
function serveDefault(context: AccessContext, home: boolean): OwnServerServe {
  if (context.noWeb === true || context.cloudflareDomain === false) return "dns-only";
  const { previous } = context;
  if (home) return (previous?.home !== undefined ? previous.serve : undefined) ?? "proxy";
  return previous?.serve ?? "tunnel";
}

/**
 * Whether the server is at home when `server.home` isn't answered: the earlier answer for the same
 * address, else yes for a private or local address ({@link suggestReachable} false), else no.
 */
function homeDefault(context: AccessContext, host?: string): boolean {
  const { previous } = context;
  if (previous !== undefined && (host === undefined || sameKnownHost(host, previous.host))) {
    return previous.home !== undefined;
  }
  return host !== undefined && suggestReachable(host) === false;
}

/** The SSH port when none is given: the earlier one for the same address, else 22. */
function portDefault({ previous }: OwnServerContext, host?: string): number {
  if (previous === undefined) return SSH_PORT;
  return host === undefined || sameHost(host, previous.host) ? previous.port : SSH_PORT;
}

/**
 * What to tell the user when `server`, checked from `split`, has another address than the earlier
 * one and no port was given: the earlier port doesn't go with it. `undefined`: nothing changed.
 */
export function portNote(
  split: Pick<FollowUps<ServerField>, "values">,
  server: Pick<OwnServerAnswers, "host" | "port">,
  options: OwnServerContext,
): string | undefined {
  const { previous } = ownContext(options);
  if (previous === undefined || !isBlank(split.values.port)) return undefined;
  if (sameHost(server.host, previous.host) || server.port === previous.port) return undefined;
  return `Your server has another address now, so OpsCrew connects to it on the usual SSH port ${server.port}, no longer on ${previous.port}. If it uses another port, answer server.port (\`opscrew interview --advanced\` asks for it).`;
}

/** The serving choices for a server at home, in the order offered. */
const HOME_SERVE_OPTIONS = [
  {
    value: "proxy",
    label: "From your home's address, behind Cloudflare's proxy (recommended)",
    hint: "Your router forwards ports 80 and 443 to this server, and a filter lets only Cloudflare's addresses in, so visitors never see your home's address. OpsCrew keeps the DNS record current when your address changes.",
  },
  {
    value: "dns-only",
    label: "From your home's address, DNS only (no Cloudflare protection)",
    hint: "Your router forwards ports 80 and 443 to this server and everyone can reach it there; DNS shows your home's address to anyone who looks it up.",
  },
  {
    value: "tunnel",
    label: "Through a Cloudflare Tunnel",
    hint: "Works on any connection, with no forwards on your router: only Cloudflare reaches the app.",
  },
] as const;

/** What `server.home`'s help says about the ISP's terms and large media. */
const HOME_TERMS =
  "Check your internet provider's terms first: residential plans often restrict running servers. Don't serve large media, such as videos or big downloads, through Cloudflare's proxy: Cloudflare's terms limit that without its paid services.";

/** `server.home`'s help for a server the user already has. */
const HOME_HELP = `Yes for a computer at home, such as a mini PC or a Raspberry Pi, that your router connects to the internet: OpsCrew serves the site from your home's own address and keeps its DNS record current when the address changes. ${HOME_TERMS}`;

/** The refusal of a `server.reachable` answer for a server at home. */
const HOME_NOT_REACHABLE =
  "server.reachable: a server at home is reached through your router's forwards; remove `server.reachable`";

const SERVE_OPTIONS = [
  {
    value: "tunnel",
    label: "Through a Cloudflare Tunnel (recommended)",
    hint: "No web port is opened on your server: only Cloudflare reaches the app, and deploys go through the tunnel too.",
  },
  {
    value: "proxy",
    label: "Directly, behind Cloudflare's proxy, with a filter",
    hint: "Ports 80 and 443 stay open, but a filter in Docker lets only Cloudflare's addresses in. Needs no Cloudflare Zero Trust. It fails closed: if the filter cannot be installed, Docker does not start and the site is down until it is fixed.",
  },
  {
    value: "dns-only",
    label: "Directly, DNS only (no Cloudflare protection)",
    hint: "Everyone can reach your server on ports 80 and 443; Cloudflare only answers DNS, so it neither hides nor protects the server.",
  },
] as const;

function reachableDefault(context: AccessContext, host?: string): boolean {
  if (context.suggestedReachable !== undefined) return context.suggestedReachable;
  const { previous } = context;
  if (
    previous?.reachable !== undefined &&
    (host === undefined || sameKnownHost(host, previous.host))
  ) {
    return previous.reachable;
  }
  return (host === undefined ? undefined : suggestReachable(host)) ?? true;
}

const sameHost = (a: string, b: string) => normalizeHostName(a) === normalizeHostName(b);
/** `a` is `b`, an address that may be unknown (a new server's, before DHCP gives it one). */
const sameKnownHost = (a: string, b: string | undefined) => b !== undefined && sameHost(a, b);
/** The same address, or both unknown. */
const sameAddress = (a: string | undefined, b: string | undefined) =>
  a === undefined || b === undefined ? a === b : sameHost(a, b);

/**
 * The question how the site is served, labelled for a server at home when `home`; none for an app
 * without a web process.
 */
function serveQuestions(context: AccessContext, home: boolean): ServerQuestion[] {
  if (context.noWeb === true) return [];
  if (context.cloudflareDomain === false) {
    return [
      {
        id: "server.serve",
        prompt: "How should your server serve the site?",
        help: "Your domain is not on Cloudflare, so the site is served directly with DNS only: everyone can reach your server on ports 80 and 443. A Cloudflare Tunnel or Cloudflare's proxy needs the domain on your Cloudflare account.",
        kind: "single-select",
        options: [SERVE_OPTIONS[2]].map((option) => ({ ...option })),
        default: "dns-only",
        required: true,
      },
    ];
  }
  return [
    home
      ? {
          id: "server.serve",
          prompt: "How should your server at home serve the site?",
          help: "From your home's own address, your router forwards the web ports to the server; behind Cloudflare's proxy visitors never see that address. The tunnel needs no forwards and works on any connection. Without a domain on Cloudflare the only choice is dns-only.",
          kind: "single-select",
          options: HOME_SERVE_OPTIONS.map((option) => ({ ...option })),
          default: serveDefault(context, true),
          required: true,
        }
      : {
          id: "server.serve",
          prompt: "If the internet can reach your server, how should it serve the site?",
          help: "Matters for a server the internet can reach with a domain on Cloudflare; a server it cannot reach always uses the Cloudflare Tunnel, and without a domain on Cloudflare the only choice is dns-only (a tunnel or Cloudflare's proxy needs the domain on your Cloudflare account). The tunnel is the safest choice: nothing on the server is open to the web.",
          kind: "single-select",
          options: SERVE_OPTIONS.map((option) => ({ ...option })),
          default: serveDefault(context, false),
          required: true,
        },
  ];
}

/**
 * The follow-up questions for a server the user already has: address, whether it is at home, SSH
 * port (22), SSH user, key (a path, or the SSH agent), whether the internet can reach the server
 * and how it serves the site (labelled for home when it is at home by default). Never a password
 * or a passphrase, and never `server.sshFrom` (answers files only).
 */
export function buildServerQuestions(given: OwnServerContext = {}): ServerQuestion[] {
  const context = ownContext(given);
  const { previous } = context;
  const home = context.home ?? homeDefault(context, context.host);
  return [
    {
      id: "server.host",
      prompt: "What is your server's address?",
      help: "Its IP address or host name, for example 203.0.113.10 or server.example.com. OpsCrew keeps it on this computer, and never in your repository, unless Bitbucket runs your deploys: its pipeline file needs it.",
      kind: "text",
      ...withDefault(previous?.host),
      required: true,
    },
    {
      id: "server.home",
      prompt: "Is this server at your home, on your home internet connection?",
      help: HOME_HELP,
      kind: "confirm",
      default: home,
      required: true,
    },
    {
      id: "server.port",
      prompt: "Which port do you connect to for SSH?",
      help: "The port this computer and GitHub Actions connect to, usually 22. When a router forwards another port to your server (for example 2222 to the server's 22), give the forwarded port (2222).",
      kind: "text",
      default: String(portDefault(context, context.host)),
      required: true,
    },
    {
      id: "server.user",
      prompt: "Which user should OpsCrew log in as?",
      help: "root, or a user that can run sudo without a password.",
      kind: "text",
      default: previous?.user ?? "root",
      required: true,
    },
    {
      id: "server.key",
      prompt: "Which SSH key should OpsCrew use?",
      help: "The path to your private key, for example ~/.ssh/id_ed25519, or `agent` to use the key in your SSH agent (also for a key with a passphrase). OpsCrew never asks for a password or passphrase.",
      kind: "text",
      default: previous === undefined ? "agent" : (previous.keyPath ?? "agent"),
      required: true,
    },
    {
      id: "server.reachable",
      prompt: "Can the internet reach this server directly?",
      help: "Yes for a rented server with a public IP address. No for a server behind a router or firewall that doesn't forward to it: OpsCrew then serves the app through a Cloudflare Tunnel, which needs a domain on your Cloudflare account. Not asked for a server at home: your router's forwards reach it.",
      kind: "confirm",
      default: reachableDefault(context, context.host),
      required: true,
    },
    ...serveQuestions(context, home),
  ];
}

/** The values of {@link SERVER_KIND_ID}. */
const SERVER_KINDS = { own: "own", shares: "shares" } as const;

/**
 * The terminal's first question for a server the user already has: one of theirs, reached with
 * their own SSH login, or the server of another of their OpsCrew apps: one OpsCrew created, or
 * one of theirs reached at its public address (the default when the earlier answers named one).
 */
export function serverKindQuestion(
  context: Pick<OwnServerContext, "previous"> = {},
): ServerQuestion {
  return {
    id: SERVER_KIND_ID,
    prompt: "Which server should the app run on?",
    kind: "single-select",
    options: [
      {
        value: SERVER_KINDS.own,
        label: "A server of yours that OpsCrew reaches over SSH",
        hint: "rented anywhere, or a computer at home; OpsCrew logs in with your own SSH key",
      },
      {
        value: SERVER_KINDS.shares,
        label: "A server another of your OpsCrew apps runs on",
        hint: "beside that app, with no server to pay for: one OpsCrew created for it, or one of yours it reaches at its public address; that app's repository must be on this computer, where it was provisioned, or on a server OpsCrew created, the server's facts that app's project exported",
      },
    ],
    default: context.previous?.shares === undefined ? SERVER_KINDS.own : SERVER_KINDS.shares,
    required: true,
  };
}

/** What {@link buildSharesQuestions} offers: the apps of the repository, and their environments. */
export interface SharesQuestionsContext {
  /** The connection recorded earlier: its `shares` pre-fills the answers. */
  previous?: OwnServerConnection;
  /** The apps of the named repository: `server.shares-app` is asked only when there are several. */
  apps?: readonly RepositoryApp[];
  /** The chosen app's environments: `server.shares-env` is asked only when there are several. */
  environments?: readonly string[];
}

/**
 * The questions naming the app whose server this app shares: its repository folder on this
 * computer, its app (only when the repository has several) and its environment (only when it has
 * several; prod by default).
 */
export function buildSharesQuestions(context: SharesQuestionsContext = {}): ServerQuestion[] {
  const shares = context.previous?.shares;
  const previous = shares !== undefined && "root" in shares ? shares : undefined;
  const apps = context.apps ?? [];
  const environments = context.environments ?? [];
  return [
    {
      id: "server.shares",
      prompt: "Where is the repository of the app whose server this app should share?",
      help: `That app's repository folder on this computer, for example /home/you/code/inventory. That app must have been provisioned from this computer. On a server OpsCrew created, OpsCrew reads that app's plan, its server's address and its deploy key there, and copies only the server's public host key. On a server of yours, this app takes that app's login to the server and the server's pinned host key, and is one more app there. Without that folder, on a server OpsCrew created: the file \`opscrew shares export\` wrote in that app's project (outside this repository, never committed), or $${SHARED_SERVER_SECRET} to read the same facts from that variable. Kept on this computer only.`,
      kind: "text",
      ...withDefault(previous?.root),
      required: true,
    },
    ...(apps.length > 1
      ? [
          {
            id: "server.shares-app",
            prompt: "Which of that repository's apps runs on the server?",
            kind: "single-select",
            options: apps.map(({ key, dir }) => ({
              value: key ?? FIRST_APP,
              label: key === undefined ? `The first app (in ${dir})` : `"${key}" (in ${dir})`,
            })),
            default: previous?.app ?? FIRST_APP,
            required: true,
          } satisfies ServerQuestion,
        ]
      : []),
    ...(environments.length > 1
      ? [
          {
            id: "server.shares-env",
            prompt: "Which of its environments runs on the server?",
            kind: "single-select",
            options: environments.map((name) => ({ value: name, label: name })),
            default: previous?.environment ?? "prod",
            required: true,
          } satisfies ServerQuestion,
        ]
      : []),
  ];
}

/**
 * A `server.shares` answer as a folder on this computer: absolute, `~/` below the home folder (as
 * `server.key`'s is), or below `root`.
 */
function sharesFolder(answer: unknown, context: Pick<OwnServerContext, "root" | "env">): string {
  const typed = ownServerKeyFile(
    { agent: false, keyPath: String(answer).trim() },
    context.env ?? {},
  );
  // A folder recorded on another system, kept from the last interview: never one inside this
  // repository, nor on Windows one on the current drive.
  if (typed !== undefined && isForeignPath(typed)) return typed;
  return context.root === undefined ? resolve(typed ?? "") : resolve(context.root, typed ?? "");
}

/**
 * True for the `server.shares` answer `$OPSCREW_SHARED_SERVER`: the server's facts in that
 * variable (in CI, the repository's secret the first app's export was sealed into).
 */
function isFactsVariable(answer: unknown): boolean {
  return String(answer).trim() === `$${SHARED_SERVER_SECRET}`;
}

/** True when `a` and `b` are the same folder (in any letter case on Windows). */
function sameFolder(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  const folder = (path: string) =>
    process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
  return folder(a) === folder(b);
}

/** The questions of `built` with the id `id`: one round of a terminal's questions. */
function only(built: ServerQuestion[], id: ServerQuestionId): ServerQuestion[] {
  return built.filter((q) => q.id === id);
}

/**
 * Asks the questions naming the app whose server this app shares, one round each: its
 * repository's folder; its app, when that repository has several; its environment, when the app
 * has several. The server's facts (a file, or `$OPSCREW_SHARED_SERVER`) name the app and its
 * environment, so nothing more is asked after them.
 */
async function askSharesQuestions(
  ask: (questions: ServerQuestion[]) => Promise<InterviewAnswers>,
  context: OwnServerContext,
): Promise<InterviewAnswers> {
  const previous = context.previous === undefined ? {} : { previous: context.previous };
  const folder = await ask(only(buildSharesQuestions(previous), "server.shares"));
  if (isBlank(folder["server.shares"]) || isFactsVariable(folder["server.shares"])) return folder;
  const root = sharesFolder(folder["server.shares"], context);
  if (await isFile(root)) return folder;
  const apps = (await mayHaveFurtherApps(root)) ? await appsOf(root) : [];
  const none: InterviewAnswers = {};
  const which =
    apps.length > 1
      ? await ask(only(buildSharesQuestions({ ...previous, apps }), "server.shares-app"))
      : none;
  const chosen = isBlank(which["server.shares-app"])
    ? undefined
    : String(which["server.shares-app"]).trim();
  const app = chosen === undefined || chosen === FIRST_APP ? undefined : chosen;
  const environments = await environmentsOf(root, app).catch((): string[] => []);
  const environment =
    environments.length > 1
      ? await ask(only(buildSharesQuestions({ ...previous, environments }), "server.shares-env"))
      : none;
  return { ...folder, ...which, ...environment };
}

/** Essential own-server follow-up questions asked in default (non-advanced) mode. */
export const ESSENTIAL_SERVER_IDS: ReadonlySet<ServerQuestionId> = new Set([
  "server.host",
  "server.user",
  "server.key",
]);

/**
 * Asks only the 3 essential follow-up questions for a server the user already has (`server.host`,
 * `server.user`, `server.key`) in default (non-advanced) interview mode.
 */
export async function askEssentialServerQuestions(
  ask: (questions: ServerQuestion[]) => Promise<InterviewAnswers>,
  context: OwnServerContext = {},
): Promise<InterviewAnswers> {
  const essential = buildServerQuestions(context).filter((q) => ESSENTIAL_SERVER_IDS.has(q.id));
  return ask(essential);
}

/**
 * Asks the remaining advanced own-server follow-up questions when the user opts into advanced
 * options after already answering `server.host`, `server.user`, `server.key`: first `server.kind`
 * (allowing them to switch to a shared server), then for their own server `server.home` (with
 * their already-typed host as context) followed by every remaining non-essential question from
 * `buildServerQuestions` (matching {@link askServerQuestions}). Merges the already-answered
 * essential fields.
 */
export async function askAdvancedServerQuestions(
  ask: (questions: ServerQuestion[]) => Promise<InterviewAnswers>,
  context: OwnServerContext = {},
  essentialAnswers: InterviewAnswers = {},
): Promise<{ kind: "own" | "shares"; answers: InterviewAnswers }> {
  const kind = await ask([serverKindQuestion(context)]);
  if (String(kind[SERVER_KIND_ID] ?? "").trim() === SERVER_KINDS.shares) {
    return { kind: "shares", answers: await askSharesQuestions(ask, context) };
  }
  const host = isBlank(essentialAnswers["server.host"])
    ? context.host
    : String(essentialAnswers["server.host"]).trim();
  const typed = { ...context, ...(host === undefined ? {} : { host }) };
  const second = await ask(only(buildServerQuestions(typed), "server.home"));
  const home = booleanAnswer(second["server.home"]);
  const rest = buildServerQuestions({ ...typed, ...(home === undefined ? {} : { home }) }).filter(
    (q) =>
      !ESSENTIAL_SERVER_IDS.has(q.id) &&
      q.id !== "server.home" &&
      !(home === true && q.id === "server.reachable"),
  );
  const more = rest.length > 0 ? await ask(rest) : {};
  return { kind: "own", answers: { ...essentialAnswers, ...second, ...more } };
}

/**
 * Asks the follow-up questions in a terminal: first which kind of server
 * ({@link serverKindQuestion}). For the server of another of the user's OpsCrew apps, the questions
 * naming that app ({@link buildSharesQuestions}). For a server of the user's, three rounds: the
 * address; then whether the server is at home, its default the one for that address; then the
 * rest, built for that address and that answer, so the serving question's labels and default
 * follow it, and without `server.reachable` at home. Answers every round's answers keyed by
 * question id, without the kind's.
 */
export async function askServerQuestions(
  ask: (questions: ServerQuestion[]) => Promise<InterviewAnswers>,
  context: OwnServerContext = {},
): Promise<InterviewAnswers> {
  const kind = await ask([serverKindQuestion(context)]);
  if (String(kind[SERVER_KIND_ID] ?? "").trim() === SERVER_KINDS.shares) {
    return askSharesQuestions(ask, context);
  }
  const first = await ask(only(buildServerQuestions(context), "server.host"));
  const host = isBlank(first["server.host"]) ? undefined : String(first["server.host"]).trim();
  const typed = { ...context, ...(host === undefined ? {} : { host }) };
  const second = await ask(only(buildServerQuestions(typed), "server.home"));
  const home = booleanAnswer(second["server.home"]);
  const rest = buildServerQuestions({ ...typed, ...(home === undefined ? {} : { home }) }).filter(
    (q) =>
      q.id !== "server.host" &&
      q.id !== "server.home" &&
      !(home === true && q.id === "server.reachable"),
  );
  return { ...first, ...second, ...(await ask(rest)) };
}

/**
 * Validates the follow-up answers for a server the user already has. Answers that were not given
 * fall back to the previous ones (port 22, the SSH agent and the reachability suggestion when
 * there are none, and port 22 for another address; at home when the address is private or local). A
 * server at home takes `server.sshFrom` and refuses `server.reachable`. Throws
 * `OpsCrewError("INVALID_INPUT")` naming each missing or invalid answer; a password or
 * passphrase is always refused, and never echoed. The answers naming another app's server
 * (`server.shares*`) are refused: only {@link answersToSharedServer} takes them.
 */
export function answersToOwnServer(
  split: Pick<FollowUps<ServerField>, "values" | "unknown">,
  options: OwnServerContext = {},
): OwnServerAnswers {
  const context = ownContext(options);
  const problems: string[] = [];
  refuseSecretAnswers(split.unknown);
  if (split.unknown.length > 0) {
    problems.push(
      `${split.unknown.join(", ")}: not a known answer (use ${OWN_FIELDS.map((f) => `server.${f}`).join(", ")})`,
    );
  }
  const { previous } = context;
  const given = (field: ServerField) => !isBlank(split.values[field]);
  const text = (field: ServerField) => String(split.values[field]).trim();
  const shares = SHARES_FIELDS.filter(given);
  if (shares.length > 0) {
    problems.push(
      `${shares.map((field) => `server.${field}`).join(", ")}: only \`opscrew interview\` and \`opscrew env add\` put an app on the server of another app`,
    );
  }

  let host = previous?.host;
  if (given("host")) {
    host = text("host").replace(/^\[(.*)\]$/, "$1");
    if (host.includes("@")) {
      problems.push("server.host: give only the address; the user goes into server.user");
      host = undefined;
    } else if (!HostSchema.safeParse(host).success) {
      problems.push("server.host: write an IP address or a host name such as server.example.com");
      host = undefined;
    }
  } else if (host === undefined) {
    problems.push("server.host (your server's address) is missing");
  }

  let port = portDefault(context, host);
  if (given("port")) {
    const value = portAnswer(split.values.port);
    if (value !== undefined) port = value;
    else problems.push("server.port: write a port number from 1 to 65535, usually 22");
  }

  let user = previous?.user;
  if (given("user")) {
    user = text("user");
    if (!USER_NAME.test(user)) {
      problems.push("server.user: write a login name such as root or ubuntu");
      user = undefined;
    }
  } else if (user === undefined) {
    problems.push("server.user (the SSH user) is missing");
  }

  const { agent, keyPath } = keyAnswer(
    split.values.key,
    { agent: previous?.agent ?? true, keyPath: previous?.keyPath },
    problems,
  );
  const access = accessAnswers(split.values, context, host, host !== undefined, problems);

  let swarm = previous?.swarm === true;
  if (!isBlank(split.values.swarm)) {
    const answer = booleanAnswer(split.values.swarm);
    if (answer === undefined) problems.push("server.swarm: answer yes or no");
    else swarm = answer;
  }
  if (swarm && access.home !== undefined) {
    problems.push(
      "server.swarm: Docker Swarm is not supported with server.home yes; answer server.home no or server.swarm no",
    );
  }
  if (problems.length > 0 || host === undefined || user === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Some answers about your server are missing or not valid: ${problems.join("; ")}.`,
      { hint: FIX_ANSWERS_HINT },
    );
  }
  return OwnServerAnswersSchema.parse({
    host,
    port,
    user,
    ...(agent ? {} : { keyPath }),
    agent,
    ...access,
    ...(swarm ? { swarm: true as const } : {}),
  });
}

/**
 * `server.key`: the path to the private key, or `agent`; `current` when it isn't given or isn't
 * valid (a plain reason is added to `problems` then). Key material is refused and never echoed.
 */
function keyAnswer(
  value: unknown,
  current: { agent: boolean; keyPath?: string | undefined },
  problems: string[],
): { agent: boolean; keyPath?: string | undefined } {
  if (isBlank(value)) return current;
  const key = String(value).trim();
  if (key.toLowerCase() === "agent") return { agent: true };
  if (looksLikePrivateKey(key)) {
    // Never echo what looks like a private key.
    throw new OpsCrewError(
      "INVALID_INPUT",
      "server.key must be the path to your SSH key file, never the key itself.",
      { hint: "Give the path, for example ~/.ssh/id_ed25519, or `agent` to use the SSH agent." },
    );
  }
  if (!ABSOLUTE_PATH.test(key) || key.startsWith("-")) {
    problems.push(
      "server.key: write the full path to the private key, such as ~/.ssh/id_ed25519, or agent",
    );
    return current;
  }
  return { agent: false, keyPath: key };
}

/**
 * How the internet reaches a server of the user's (`server.home`, `server.reachable`,
 * `server.sshFrom`, `server.serve`), with the defaults for the address `host` (unknown for a new
 * server given its address by DHCP; `known` says whether it is known or will be). Each missing or
 * invalid answer, and a domain too deep for how the site is served, adds a reason to `problems`.
 */
function accessAnswers(
  values: Partial<Record<"home" | "reachable" | "sshFrom" | "serve", unknown>>,
  context: AccessContext,
  host: string | undefined,
  known: boolean,
  problems: string[],
): { home?: OwnServerHome; reachable?: boolean; serve: OwnServerServe } {
  const { previous } = context;
  const given = (field: keyof typeof values) => !isBlank(values[field]);
  let home = homeDefault(context, host);
  if (given("home")) {
    const answer = booleanAnswer(values.home);
    if (answer === undefined) problems.push("server.home: answer yes or no");
    else home = answer;
  }

  let reachable: boolean | undefined;
  if (given("reachable")) {
    if (home) problems.push(HOME_NOT_REACHABLE);
    else {
      reachable = booleanAnswer(values.reachable);
      if (reachable === undefined) problems.push("server.reachable: answer yes or no");
    }
  }

  const samePrevious = previous !== undefined && known && sameAddress(previous.host, host);
  let sshFrom = samePrevious ? previous.home?.sshFrom : undefined;
  if (given("sshFrom")) {
    if (!home) {
      problems.push(
        "server.sshFrom: only a server at home limits SSH to the networks it names; answer server.home yes, or remove server.sshFrom",
      );
    } else {
      const sources = sshSources(values.sshFrom);
      if (typeof sources === "string") problems.push(`server.sshFrom: ${sources}`);
      else sshFrom = sources;
    }
  }

  let serve = serveDefault(context, home);
  if (given("serve")) {
    const answer = String(values.serve).trim().toLowerCase();
    if (!(SERVE_VALUES as readonly string[]).includes(answer)) {
      problems.push("server.serve: answer tunnel, proxy or dns-only");
    } else if (context.cloudflareDomain === false && answer !== "dns-only") {
      problems.push(
        "server.serve: without a domain on Cloudflare the site can only be served with DNS only (dns-only)",
      );
    } else {
      serve = answer as OwnServerServe;
    }
  }

  // Behind Cloudflare's proxy the web filter publishes the site on IPv4 only.
  const knownIpv4 =
    previous?.publicIpv4 !== undefined && host !== undefined && sameKnownHost(host, previous.host);
  if (!home && serve === "proxy" && host?.includes(":") && !knownIpv4) {
    problems.push(
      "server.serve: proxy needs your server's public IPv4 address (behind Cloudflare's proxy OpsCrew publishes the site on IPv4 only); give the IPv4 address as server.host, or answer tunnel",
    );
  }

  // Through the tunnel or behind the proxy Cloudflare serves the domain with its own certificate.
  const unreachable = !home && known && (reachable ?? reachableDefault(context, host)) === false;
  if (context.domain !== undefined && context.cloudflareDomain !== false) {
    const deep =
      unreachable || serve === "tunnel"
        ? deepDomainProblem(
            context.domain,
            home
              ? "serve it with DNS only (server.serve dns-only)"
              : "if the internet can reach your server, serve it with DNS only (server.reachable yes, server.serve dns-only)",
          )
        : serve === "proxy"
          ? deepDomainProblem(context.domain, "serve it with DNS only (server.serve dns-only)")
          : undefined;
    if (deep !== undefined) problems.push(`domain: ${deep.reason}; ${deep.next}`);
  }

  return {
    ...(home
      ? { home: sshFrom === undefined ? {} : { sshFrom } }
      : { reachable: reachable ?? reachableDefault(context, host) }),
    serve,
  };
}

/**
 * `server.sshFrom`: space-separated addresses or networks (or a list of them), each in the form nft
 * prints it, without repeats; a plain reason when they aren't. The reason names positions, never
 * the values: one may be the home's public address.
 */
function sshSources(value: unknown): string[] | string {
  const items = Array.isArray(value)
    ? value.map((item) => String(item).trim())
    : String(value).trim().split(/\s+/);
  const bad = items.flatMap((item, i) =>
    canonicalSshSource(item) === null ? [String(i + 1)] : [],
  );
  if (bad.length > 0) {
    return `${bad.length === 1 ? "source" : "sources"} ${listText(bad)} ${bad.length === 1 ? "is not an address or network" : "are not addresses or networks"}: give IPv4 or IPv6 addresses or networks separated by spaces, such as 192.168.1.0/24 or 2001:db8::/32 (not every address, /0, nor a special IPv6 form such as ::1)`;
  }
  const sources = [...new Set(items.map((item) => canonicalSshSource(item) as string))];
  if (sources.length > MAX_SSH_SOURCES) {
    return `name at most ${MAX_SSH_SOURCES} sources (there are ${sources.length}); use networks that hold several addresses, such as 192.168.1.0/24`;
  }
  return sources;
}

/**
 * Records the answers in OpsCrew's local state (`.opscrew/server.json` → `own`, gitignored)
 * through `recordOwnServer`. For the same address and port as `pinned` (by default the connection
 * recorded there; another environment's on the same server) the pinned host key and the public
 * addresses are kept (a server at home keeps no public address); when either changed they are
 * dropped, so the next connection shows the new server's host key for confirmation again. The
 * home's network classification and outside check are written again by design and verify.
 */
export async function recordOwnServerAnswers(
  paths: ProjectPaths,
  answers: OwnServerAnswers,
  pinned?: OwnServerConnection,
): Promise<void> {
  const server = OwnServerAnswersSchema.parse(answers);
  pinned ??= await readOwnServer(paths);
  // A server at home keeps no public address: it is detected again on every run.
  const kept =
    pinned !== undefined && sameHost(pinned.host, server.host) && pinned.port === server.port
      ? {
          ...(pinned.hostKey !== undefined ? { hostKey: pinned.hostKey } : {}),
          ...(server.home === undefined && pinned.publicIpv4 !== undefined
            ? { publicIpv4: pinned.publicIpv4 }
            : {}),
          ...(server.home === undefined && pinned.publicIpv6 !== undefined
            ? { publicIpv6: pinned.publicIpv6 }
            : {}),
        }
      : {};
  await recordOwnServer(paths, { ...server, ...kept });
}

/** Options of {@link buildCreatedServerQuestions} and {@link answersToCreatedServer}. */
export interface CreatedServerContext
  extends Pick<OwnServerContext, "suggestedReachable" | "cloudflareDomain" | "domain" | "noWeb"> {
  /** The provider that creates the server, one whose servers are set up by host plans. */
  provider: string;
  /** The answers recorded earlier (`.opscrew/server.json` → `created`); pre-filled as defaults. */
  previous?: CreatedServer;
  /** The address typed in an earlier round of a terminal's questions. */
  address?: string;
  /** Whether the server's network is at home, as typed in an earlier round. */
  home?: boolean;
}

/** True for the answer `dhcp` (in any letter case). */
const isDhcp = (address: string) => address.trim().toLowerCase() === "dhcp";

/** The IPv4 address of `192.168.1.50/24`; `undefined` for `dhcp`, which is learnt at provision. */
export function addressHost(address: string): string | undefined {
  return isDhcp(address) ? undefined : address.trim().split("/")[0];
}

/** `context` for the access answers, whose earlier address is the recorded one's. */
function createdAccess(context: CreatedServerContext): AccessContext {
  const { provider: _provider, previous, address: _address, ...rest } = context;
  if (previous === undefined) return rest;
  const host = previous.address === undefined ? undefined : addressHost(previous.address);
  return { ...rest, previous: { ...previous, ...(host === undefined ? {} : { host }) } };
}

/** "new VM" and the provider's name, for the questions and refusals. */
function createdNames(provider: string): { noun: string; displayName: string } {
  const { serverNoun, displayName } = cloudProvider(provider);
  return { noun: `new ${serverNoun}`, displayName };
}

/**
 * The follow-up questions for a new server OpsCrew creates on the user's own hardware: its address
 * with the network's prefix (or `dhcp`), the gateway (not with `dhcp`), whether its network is the
 * user's home connection, the SSH key OpsCrew logs in with (a path, or the SSH agent), whether the
 * internet reaches it and how it serves the site. Never an address to reach it by, a port, a user,
 * a password or a passphrase: OpsCrew gives the server its address and its login.
 */
export function buildCreatedServerQuestions(context: CreatedServerContext): ServerQuestion[] {
  const { noun, displayName } = createdNames(context.provider);
  const { previous } = context;
  const access = createdAccess(context);
  const address = context.address ?? previous?.address;
  const host = address === undefined ? undefined : addressHost(address);
  const home = context.home ?? homeDefault(access, host);
  return [
    {
      id: "server.address",
      prompt: `What address should the ${noun} on ${displayName} have?`,
      help: "Its IPv4 address with the network's prefix, for example 192.168.1.50/24, or `dhcp` to take one from your network's DHCP server (OpsCrew then reads it from the guest agent, which your template needs). OpsCrew keeps it on this computer, and never in your repository, unless Bitbucket runs your deploys: its pipeline file needs it.",
      kind: "text",
      ...withDefault(previous?.address),
      required: true,
    },
    ...(address !== undefined && isDhcp(address)
      ? []
      : [
          {
            id: "server.gateway",
            prompt: `Which gateway does the ${noun}'s network use?`,
            help: "Your router's address in that network, for example 192.168.1.1. OpsCrew keeps it on this computer only. Not asked with dhcp, where the network gives the gateway.",
            kind: "text",
            ...withDefault(previous?.gateway),
            required: true,
          } satisfies ServerQuestion,
        ]),
    {
      id: "server.home",
      prompt: `Is the ${noun}'s network your home internet connection?`,
      help: `Yes when your router at home connects that network to the internet: OpsCrew serves the site from your home's own address and keeps its DNS record current when the address changes. ${HOME_TERMS}`,
      kind: "confirm",
      default: home,
      required: true,
    },
    {
      id: "server.key",
      prompt: `Which SSH key should OpsCrew log in to the ${noun} with?`,
      help: "The path to your private key, for example ~/.ssh/id_ed25519, or `agent` to use the key in your SSH agent (also for a key with a passphrase). OpsCrew gives the new server its public half when it creates it, and never asks for a password or passphrase.",
      kind: "text",
      default: previous?.keyPath ?? "agent",
      required: true,
    },
    {
      id: "server.reachable",
      prompt: `Can the internet reach the ${noun} directly?`,
      help: "Yes when its address is a static public one. No for a network nothing outside reaches: OpsCrew then serves the app through a Cloudflare Tunnel, which needs a domain on your Cloudflare account. Not asked at home: your router's forwards reach it.",
      kind: "confirm",
      default: reachableDefault(access, host),
      required: true,
    },
    ...serveQuestions(access, home),
  ];
}

/**
 * Asks the follow-up questions for a new server OpsCrew creates on the user's own hardware in a
 * terminal, in three rounds: the address; then the gateway (not with `dhcp`) and whether its
 * network is at home, its default the one for that address; then the rest, built for those
 * answers, without `server.reachable` at home. Answers every round's answers keyed by question id.
 */
export async function askCreatedServerQuestions(
  ask: (questions: ServerQuestion[]) => Promise<InterviewAnswers>,
  context: CreatedServerContext,
): Promise<InterviewAnswers> {
  const first = await ask(only(buildCreatedServerQuestions(context), "server.address"));
  const address = isBlank(first["server.address"])
    ? undefined
    : String(first["server.address"]).trim();
  const typed = { ...context, ...(address === undefined ? {} : { address }) };
  const second = await ask(
    buildCreatedServerQuestions(typed).filter(
      (q) => q.id === "server.gateway" || q.id === "server.home",
    ),
  );
  const home = booleanAnswer(second["server.home"]);
  const rest = buildCreatedServerQuestions({
    ...typed,
    ...(home === undefined ? {} : { home }),
  }).filter(
    (q) =>
      !["server.address", "server.gateway", "server.home"].includes(q.id) &&
      !(home === true && q.id === "server.reachable"),
  );
  return { ...first, ...second, ...(await ask(rest)) };
}

/**
 * Validates the follow-up answers for a new server OpsCrew creates on the user's own hardware.
 * Answers that were not given fall back to `context.previous` (the SSH agent and the suggestions
 * for the address when there is none). The address is IPv4 with the network's prefix, or `dhcp`;
 * a static address needs a gateway in its network, and `dhcp` takes none. The access answers are
 * those of a server the user already has; served directly (not at home, not through the tunnel)
 * the address must be a static public one. Throws `OpsCrewError("INVALID_INPUT")` naming each
 * missing or invalid answer; a password, a passphrase or key material is always refused, and never
 * echoed.
 */
export function answersToCreatedServer(
  split: Pick<FollowUps<CreatedServerField>, "values" | "unknown">,
  context: CreatedServerContext,
): CreatedServer {
  const { noun } = createdNames(context.provider);
  const { previous } = context;
  const problems: string[] = [];
  refuseSecretAnswers(split.unknown);
  if (split.unknown.length > 0) {
    problems.push(
      `${split.unknown.join(", ")}: not asked for a ${noun} (use ${CREATED_SERVER_FIELDS.map((f) => `server.${f}`).join(", ")})`,
    );
  }
  const given = (field: CreatedServerField) => !isBlank(split.values[field]);
  const text = (field: CreatedServerField) => String(split.values[field]).trim();

  let address = previous?.address;
  if (given("address")) {
    const typed = text("address");
    if (isDhcp(typed)) address = "dhcp";
    else if (z.cidrv4().safeParse(typed).success) address = typed;
    else {
      address = undefined;
      problems.push(
        z.ipv4().safeParse(typed).success
          ? "server.address: add the network's prefix, such as 192.168.1.50/24"
          : "server.address: write an IPv4 address with its network's prefix, such as 192.168.1.50/24, or dhcp",
      );
    }
  } else if (address === undefined) {
    problems.push(`server.address (the ${noun}'s address) is missing`);
  }

  let gateway = previous?.gateway;
  if (address === "dhcp") {
    if (given("gateway")) {
      problems.push(
        "server.gateway: with dhcp the network gives the gateway; remove server.gateway",
      );
    }
    gateway = undefined;
  } else {
    if (given("gateway")) gateway = text("gateway");
    if (address !== undefined) {
      if (gateway === undefined) {
        problems.push("server.gateway (the gateway of the network) is missing");
      } else if (!z.ipv4().safeParse(gateway).success || !gatewayInNetwork(address, gateway)) {
        problems.push(
          `server.gateway: write another address in the network of ${address}, such as your router's`,
        );
      }
    }
  }

  const { agent, keyPath } = keyAnswer(
    split.values.key,
    { agent: previous?.agent ?? true, keyPath: previous?.keyPath },
    problems,
  );
  const host = address === undefined ? undefined : addressHost(address);
  const access = accessAnswers(split.values, createdAccess(context), host, true, problems);
  // Served directly, its DNS record points at the server before it exists: only a static public
  // address can be known then. At home and through the tunnel any address works.
  const direct =
    access.home === undefined && access.reachable === true && access.serve !== "tunnel";
  if (address !== undefined && direct && (host === undefined || !isPublicAddress(host))) {
    problems.push(
      `server.address: serving the site directly needs a static public address (such as 203.0.113.10/24), because its DNS record points there before the ${noun} exists; give one, answer server.home yes when its network is your home internet connection, or answer server.reachable no to serve it through a Cloudflare Tunnel`,
    );
  }

  if (problems.length > 0 || address === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Some answers about the ${noun} are missing or not valid: ${problems.join("; ")}.`,
      { hint: FIX_ANSWERS_HINT },
    );
  }
  return CreatedServerSchema.parse({
    address,
    ...(gateway === undefined ? {} : { gateway }),
    ...(agent ? {} : { keyPath }),
    agent,
    ...access,
  });
}

/**
 * The follow-up questions for a new server OpsCrew orders in a declared provider location and sets
 * up by host plans (OVHcloud VPS): the SSH key OpsCrew logs in with and how the site is served.
 * Never asks for a LAN address, gateway, home network, password or passphrase.
 */
export function buildOrderedCreatedServerQuestions(
  context: Pick<
    CreatedServerContext,
    "provider" | "previous" | "cloudflareDomain" | "domain" | "noWeb"
  >,
): ServerQuestion[] {
  const { displayName, serverNoun } = cloudProvider(context.provider);
  const { previous } = context;
  const access: AccessContext = {
    ...(context.cloudflareDomain !== undefined
      ? { cloudflareDomain: context.cloudflareDomain }
      : {}),
    ...(context.domain !== undefined ? { domain: context.domain } : {}),
    ...(context.noWeb !== undefined ? { noWeb: context.noWeb } : {}),
    ...(previous !== undefined ? { previous: { reachable: true, serve: previous.serve } } : {}),
  };
  return [
    {
      id: "server.key",
      prompt: `Which SSH key should OpsCrew log in to the new ${serverNoun} with?`,
      help: `The path to the private key whose public half OpsCrew gives ${displayName} when ordering the ${serverNoun}, for example ~/.ssh/id_ed25519, or \`agent\` to use the key in your SSH agent. OpsCrew sets the ${serverNoun} up over SSH with it and never asks for a password or passphrase.`,
      kind: "text",
      default: previous?.keyPath ?? "agent",
      required: true,
    },
    ...serveQuestions(access, false),
  ];
}

/**
 * Validates the follow-up answers for a new server OpsCrew orders in a declared provider location
 * (OVHcloud VPS): only `server.key` and `server.serve`, never a LAN address or gateway.
 */
export function answersToOrderedCreatedServer(
  split: Pick<FollowUps<OrderedCreatedServerField>, "values" | "unknown">,
  context: Pick<
    CreatedServerContext,
    "provider" | "previous" | "cloudflareDomain" | "domain" | "noWeb"
  >,
): CreatedServer {
  const { serverNoun } = cloudProvider(context.provider);
  const { previous } = context;
  const problems: string[] = [];
  refuseSecretAnswers(split.unknown);
  if (split.unknown.length > 0) {
    problems.push(
      `${split.unknown.join(", ")}: not asked for a ${serverNoun} ordered at its provider (use ${ORDERED_CREATED_SERVER_FIELDS.map((f) => `server.${f}`).join(", ")})`,
    );
  }
  const { agent, keyPath } = keyAnswer(
    split.values.key,
    { agent: previous?.agent ?? true, keyPath: previous?.keyPath },
    problems,
  );
  const accessContext: AccessContext = {
    ...(context.cloudflareDomain !== undefined
      ? { cloudflareDomain: context.cloudflareDomain }
      : {}),
    ...(context.domain !== undefined ? { domain: context.domain } : {}),
    ...(context.noWeb !== undefined ? { noWeb: context.noWeb } : {}),
    ...(previous !== undefined ? { previous: { reachable: true, serve: previous.serve } } : {}),
  };
  const access = accessAnswers(
    { reachable: "yes", serve: split.values.serve },
    accessContext,
    undefined,
    false,
    problems,
  );
  if (problems.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Some answers about the ${serverNoun} are missing or not valid: ${problems.join("; ")}.`,
      { hint: FIX_ANSWERS_HINT },
    );
  }
  const sameProvider = previous?.provider === context.provider;
  return CreatedServerSchema.parse({
    provider: context.provider,
    ...(sameProvider && previous?.imageId !== undefined ? { imageId: previous.imageId } : {}),
    ...(sameProvider && previous?.imageServerId !== undefined
      ? { imageServerId: previous.imageServerId }
      : {}),
    ...(sameProvider && previous?.adminKeyFingerprint !== undefined
      ? { adminKeyFingerprint: previous.adminKeyFingerprint }
      : {}),
    ...(agent ? {} : { keyPath }),
    agent,
    reachable: true,
    serve: access.serve,
  });
}

/** Options of {@link buildAdoptedServerQuestions} and {@link answersToAdoptedServer}. */
export interface AdoptedServerContext
  extends Pick<OwnServerContext, "cloudflareDomain" | "domain" | "noWeb"> {
  /** The provider the server was ordered at, one whose servers OpsCrew adopts. */
  provider: string;
  /** The answers recorded earlier (`.opscrew/server.json` → `adopted`); pre-filled as defaults. */
  previous?: AdoptedServer;
}

/** `context` for the access answers of a server the internet reaches, as an adopted one is. */
function adoptedAccess(context: AdoptedServerContext): AccessContext {
  const { provider: _provider, previous, ...rest } = context;
  return previous === undefined
    ? rest
    : { ...rest, previous: { reachable: true, serve: previous.serve } };
}

/**
 * The follow-up questions for a server the user ordered in its provider's portal, which OpsCrew
 * adopts once the plan is approved: its id in the provider's panel, the SSH key of its root login
 * (a path, or the SSH agent) and how it serves the site. Never an address, a port, a user, a
 * password or a passphrase: provision reads the address from the provider, and logs in as root.
 */
export function buildAdoptedServerQuestions(context: AdoptedServerContext): ServerQuestion[] {
  const { displayName, serverNoun, texts } = cloudProvider(context.provider);
  const { previous } = context;
  return [
    {
      id: "server.id",
      prompt: `What is the id of the ${serverNoun} you ordered at ${displayName}?`,
      help: `The number ${texts.runbook.console} shows for the ${serverNoun}, for example 123456. OpsCrew adopts it once you approve the plan, and never wipes or reinstalls it: order it with Ubuntu 24.04 and your SSH key for root.`,
      kind: "text",
      ...withDefault(previous?.serverId),
      required: true,
    },
    {
      id: "server.key",
      prompt: `Which SSH key logs in to the ${serverNoun} as root?`,
      help: `The path to the private key whose public half you gave ${displayName} for the ${serverNoun}'s root login, for example ~/.ssh/id_ed25519, or \`agent\` to use the key in your SSH agent. OpsCrew sets the ${serverNoun} up over SSH with it and never asks for a password or passphrase.`,
      kind: "text",
      default: previous?.keyPath ?? "agent",
      required: true,
    },
    ...serveQuestions(adoptedAccess(context), false),
  ];
}

/**
 * Validates the follow-up answers for a server OpsCrew adopts. Answers that were not given fall
 * back to `context.previous` (the SSH agent when there is none). The id is the provider's numeric
 * id; the serving answer is a reachable server's. Throws `OpsCrewError("INVALID_INPUT")` naming
 * each missing or invalid answer; a password, a passphrase or key material is always refused, and
 * never echoed.
 */
export function answersToAdoptedServer(
  split: Pick<FollowUps<AdoptedServerField>, "values" | "unknown">,
  context: AdoptedServerContext,
): AdoptedServer {
  const { serverNoun } = cloudProvider(context.provider);
  const { previous } = context;
  const problems: string[] = [];
  refuseSecretAnswers(split.unknown);
  if (split.unknown.length > 0) {
    problems.push(
      `${split.unknown.join(", ")}: not asked for a ${serverNoun} you ordered (use ${ADOPTED_SERVER_FIELDS.map((f) => `server.${f}`).join(", ")})`,
    );
  }
  let serverId = previous?.serverId;
  if (!isBlank(split.values.id)) {
    const typed = String(split.values.id).trim();
    serverId = /^[1-9][0-9]*$/.test(typed) ? typed : undefined;
    if (serverId === undefined) {
      problems.push(`server.id: write the ${serverNoun}'s numeric id, such as 123456`);
    }
  } else if (serverId === undefined) {
    problems.push(`server.id (the id of the ${serverNoun} you ordered) is missing`);
  }
  const { agent, keyPath } = keyAnswer(
    split.values.key,
    { agent: previous?.agent ?? true, keyPath: previous?.keyPath },
    problems,
  );
  const access = accessAnswers(
    { reachable: "yes", serve: split.values.serve },
    adoptedAccess(context),
    undefined,
    false,
    problems,
  );
  if (problems.length > 0 || serverId === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Some answers about the ${serverNoun} you ordered are missing or not valid: ${problems.join("; ")}.`,
      { hint: FIX_ANSWERS_HINT },
    );
  }
  // The same server keeps the addresses provision read; another one's are read again.
  const same = previous?.serverId === serverId;
  return AdoptedServerSchema.parse({
    serverId,
    ...(same && previous.ipv4 !== undefined ? { ipv4: previous.ipv4 } : {}),
    ...(same && previous.ipv6 !== undefined ? { ipv6: previous.ipv6 } : {}),
    ...(agent ? {} : { keyPath }),
    agent,
    serve: access.serve,
  });
}

/** True when `path` is a file on this computer. */
async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * The server's facts a `server.shares` answer names (feature 095): `$OPSCREW_SHARED_SERVER` reads
 * them from that variable of `context.env`, a file (`~/` and relative as a folder's) from that
 * file; `undefined` for any other answer, a folder's. Refused before any change: the variable
 * unset or empty, a file inside the repository folder `context.root` (it holds the server's
 * address, so it is never committed), and facts {@link readFacts} refuses.
 * @throws OpsCrewError `INVALID_INPUT`, ending "Nothing was changed.".
 */
async function factsAnswer(
  answer: string,
  context: Pick<OwnServerContext, "root" | "env">,
): Promise<FactsReference | undefined> {
  if (isFactsVariable(answer)) {
    const value = context.env?.[SHARED_SERVER_SECRET];
    if (value === undefined || value.trim() === "") {
      throw refusedBeforeChange(
        "INVALID_INPUT",
        `server.shares names ${answer}, but the variable ${SHARED_SERVER_SECRET} is not set or is empty.`,
        `Set ${SHARED_SERVER_SECRET} to the server's facts \`opscrew shares export\` wrote in the first app's project (in CI, the repository's secret of that name), or answer server.shares with the file they are in, and run the command again.`,
      );
    }
    return { facts: readFacts(value, answer).facts };
  }
  const file = sharesFolder(answer, context);
  if (!(await isFile(file))) return undefined;
  if (!isOutsideRepository(context.root ?? "", file)) {
    throw refusedBeforeChange(
      "INVALID_INPUT",
      `The server's facts file ${file} is inside the repository folder, where it could be committed, and it holds the server's address.`,
      "Move the file out of the repository folder and never commit it, then answer server.shares with its new place and run the command again.",
    );
  }
  return { facts: readFacts(await readFile(file, "utf8"), file).facts };
}

/**
 * The app whose server this app shares, from the `server.shares*` answers: its repository folder
 * on this computer (`server.shares`, which must exist; a relative one is read from
 * `context.root`), its app key (`server.shares-app`, `.` or absent for the repository's first app)
 * and its environment (`server.shares-env`, prod by default). Answers left out keep the ones of
 * `context.previous` for the same folder. With no server answer at all, an earlier record's
 * folder reference is kept: the same server again (as `opscrew env add` offers prod's). Without
 * that folder, `server.shares` names the server's facts instead (a file outside the repository
 * folder, or `$OPSCREW_SHARED_SERVER`), which name the app and its environment: the reference is
 * then the facts ({@link factsAnswer}). `undefined` when the answers are about a server of the
 * user's own ({@link answersToOwnServer}).
 * @throws OpsCrewError `INVALID_INPUT` naming each missing or invalid answer, and the address or
 * login answers given beside it (they come from the other app's server), or the app and
 * environment answers beside the facts (they name them).
 */
export async function answersToSharedServer(
  split: Pick<FollowUps<ServerField>, "values" | "unknown">,
  context: Pick<OwnServerContext, "previous" | "root" | "env">,
): Promise<OwnShares | undefined> {
  const given = (field: ServerField) => !isBlank(split.values[field]);
  const text = (field: ServerField) => String(split.values[field]).trim();
  const shares = context.previous?.shares;
  const previous = shares !== undefined && "root" in shares ? shares : undefined;
  if (!SHARES_FIELDS.some(given)) {
    return hasFollowUps(split) ? undefined : previous;
  }
  refuseSecretAnswers(split.unknown);
  const problems: string[] = [];
  if (split.unknown.length > 0) {
    problems.push(
      `${split.unknown.join(", ")}: not a known answer (use ${SHARES_FIELDS.map((f) => `server.${f}`).join(", ")})`,
    );
  }
  const own = OWN_FIELDS.filter(given);
  if (own.length > 0) {
    problems.push(
      `${own.map((field) => `server.${field}`).join(", ")}: the address and the login come from the other app's server; remove ${own.length === 1 ? "it" : "them"}, or remove server.shares to name a server of yours`,
    );
  }
  const invalid = () =>
    new OpsCrewError(
      "INVALID_INPUT",
      `Some answers about the server this app shares are missing or not valid: ${problems.join("; ")}.`,
      { hint: FIX_ANSWERS_HINT },
    );
  const facts = given("shares") ? await factsAnswer(text("shares"), context) : undefined;
  if (facts !== undefined) {
    const named = (["shares-app", "shares-env"] as const).filter(given);
    if (named.length > 0) {
      problems.push(
        `${named.map((field) => `server.${field}`).join(", ")}: the server's facts name the app and its environment; remove ${named.length === 1 ? "it" : "them"}`,
      );
    }
    if (problems.length > 0) throw invalid();
    return facts;
  }
  let root = previous?.root;
  if (given("shares")) {
    root = sharesFolder(text("shares"), context);
    if (!isFolderHere(root)) {
      problems.push(
        `server.shares: there is no ${isForeignPath(root) ? "such folder" : `folder ${root}`} on this computer; give the repository folder of the app whose server this app shares`,
      );
    }
  } else if (root === undefined) {
    problems.push(
      "server.shares (the repository folder of the app whose server this app shares) is missing",
    );
  }
  const same = sameFolder(root, previous?.root);
  let app = same ? previous?.app : undefined;
  if (given("shares-app")) {
    const key = text("shares-app");
    if (key === FIRST_APP) app = undefined;
    else if (AppKeySchema.safeParse(key).success) app = key;
    else {
      problems.push(
        `server.shares-app: write the app's key as \`opscrew app list\` shows it in that repository, or ${FIRST_APP} for its first app`,
      );
    }
  }
  let environment =
    previous !== undefined && same && app === previous.app ? previous.environment : "prod";
  if (given("shares-env")) {
    const name = text("shares-env");
    if (EnvironmentNameSchema.safeParse(name).success) environment = name;
    else problems.push("server.shares-env: write the environment's name, such as prod or staging");
  }
  if (problems.length > 0 || root === undefined) throw invalid();
  return { root, ...(app === undefined ? {} : { app }), environment };
}

/**
 * Records a second app's login to the server it shares (`.opscrew/server.json` → `own`, local
 * only): the reference `shares`, the first app's address and port (`server`), the `deploy` user
 * and this app's own deploy key's path, which provision fills. For the same address and port the
 * public addresses of `pinned` (by default `previous`, this app's record so far; prod's for a new
 * environment) are kept; its pinned host key only while it is the first app's pin now
 * (`server.hostKey`), and `previous`'s `joined` with it: this app's own deploy key is on that
 * server already. A server recreated at the same address, with a new key, keeps neither. With the
 * server's facts (feature 095) the app is always `joined` with `server.hostKey` (the first app's
 * project joins its key), and the facts' host key is pinned in this app's `known_hosts` under
 * `server`'s address and port.
 */
export async function recordSharedServerAnswers(
  paths: ProjectPaths,
  shares: OwnShares,
  server: { host: string; port: number; hostKey: string },
  previous?: OwnServerConnection,
  pinned: OwnServerConnection | undefined = previous,
): Promise<void> {
  const same = (record: OwnServerConnection | undefined): record is OwnServerConnection =>
    record !== undefined && sameHost(record.host, server.host) && record.port === server.port;
  const kept = same(pinned)
    ? {
        ...(pinned.hostKey === server.hostKey ? { hostKey: server.hostKey } : {}),
        ...(pinned.publicIpv4 === undefined ? {} : { publicIpv4: pinned.publicIpv4 }),
        ...(pinned.publicIpv6 === undefined ? {} : { publicIpv6: pinned.publicIpv6 }),
      }
    : {};
  const joined =
    "facts" in shares ||
    (same(previous) && previous.joined === true && previous.hostKey === server.hostKey)
      ? { hostKey: server.hostKey, joined: true as const }
      : {};
  await recordOwnServer(paths, {
    host: server.host,
    port: server.port,
    user: "deploy",
    agent: false,
    keyPath: paths.files.deployKey,
    shares,
    ...kept,
    ...joined,
  });
  if ("facts" in shares) {
    const name = knownHostsName(server.host, server.port);
    await writeKnownHost(paths.files.knownHosts, name, [shares.facts.hostKey]);
  }
}
