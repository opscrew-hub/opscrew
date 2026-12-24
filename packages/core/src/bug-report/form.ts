import { readdir, stat } from "node:fs/promises";
import { isIPv4, isIPv6 } from "node:net";
import { homedir as osHomedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { redactOutput } from "../key-lines";
import { readTextIfExists } from "../paths";
import { Redactor } from "../redact";
import { sha256Hex } from "../values";

/** Public repository and form constants matching `.github/ISSUE_TEMPLATE/bug-report.yml`. */
export const BUG_REPORT_REPO = "opscrew-hub/opscrew";
export const BUG_REPORT_REPO_URL = `https://github.com/${BUG_REPORT_REPO}`;
export const BUG_REPORT_LABEL = "bug";
export const BUG_REPORT_TEMPLATE = "bug-report.yml";
export const BUG_REPORT_FORM_BASE_URL = `${BUG_REPORT_REPO_URL}/issues/new?template=${BUG_REPORT_TEMPLATE}`;
export const BUG_REPORT_TITLE_PREFIX = "[Bug] ";
export const MAX_REDACTED_OUTPUT_CHARS = 4_000;
/** Conservative limit above which prefilled GitHub issue URLs can be rejected or truncated by browsers/proxies. */
export const MAX_FORM_URL_LENGTH = 7_500;

/** Ordered required fields from `.github/ISSUE_TEMPLATE/bug-report.yml`. */
export const BUG_REPORT_FORM_FIELDS = [
  { key: "opscrewVersion", id: "opscrew-version", label: "OpsCrew version", codeBlock: false },
  { key: "commandOrTool", id: "command-or-tool", label: "Command or tool", codeBlock: false },
  { key: "harness", id: "harness", label: "Harness", codeBlock: false },
  { key: "environment", id: "environment", label: "Environment", codeBlock: false },
  { key: "expected", id: "expected", label: "Expected behavior", codeBlock: false },
  { key: "actual", id: "actual", label: "Actual behavior", codeBlock: false },
  { key: "reproduction", id: "reproduction", label: "Steps to reproduce", codeBlock: false },
  {
    key: "redactedOutput",
    id: "redacted-output",
    label: "Redacted error or output",
    codeBlock: true,
  },
] as const;

const requiredText = (label: string) =>
  z.string().trim().min(1, `${label} is required by .github/ISSUE_TEMPLATE/bug-report.yml.`);

export const BugReportDraftSchema = z.object({
  title: requiredText("Issue title"),
  opscrewVersion: requiredText("OpsCrew version"),
  commandOrTool: requiredText("Command or tool"),
  harness: requiredText("Harness"),
  environment: requiredText("Environment"),
  expected: requiredText("Expected behavior"),
  actual: requiredText("Actual behavior"),
  reproduction: requiredText("Steps to reproduce"),
  redactedOutput: requiredText("Redacted error or output"),
});

export type BugReportDraft = z.infer<typeof BugReportDraftSchema>;

export interface PreparedBugReport {
  draft: BugReportDraft;
  title: string;
  body: string;
  destination: string;
  repo: string;
  label: string;
  formUrl: string;
  formUrlTooLong: boolean;
  hadRedactions: boolean;
  outputTruncated: boolean;
}

export interface RedactBugReportOptions {
  /** Additional known-sensitive literals (private repo names, hosts, emails, paths) to mask. */
  privateValues?: readonly string[];
  /** Custom redactor instance (defaults to a fresh OpsCrew `Redactor`). */
  redactor?: Redactor;
}

export interface PersonalRedactionContext {
  cwd?: string;
  homedir?: string;
}

export interface CollectedPersonalRedactions {
  /** Absolute paths (home directory, repository root, working directory) masked as literals/names. */
  paths: string[];
  /** Private identifiers (git remote owner/repo, `.opscrew/server.json` addresses) masked as names/literals. */
  names: string[];
  /** CIDR ranges (e.g. `own.home.sshFrom`) whose contained IP addresses must also be masked. */
  cidrs?: string[];
}

export function normalizeTitle(title: string): string {
  const trimmed = title.trim();
  return trimmed.startsWith(BUG_REPORT_TITLE_PREFIX)
    ? trimmed
    : `${BUG_REPORT_TITLE_PREFIX}${trimmed}`;
}

function fenceTextBlock(content: string): string {
  const matches = content.match(/`{3,}/g);
  const longest = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}text\n${content}\n${fence}`;
}

/**
 * Computes the exact SHA-256 approval hash binding a user's review to one posting account and the
 * exact redacted title and body: `sha256(account + "\n" + title + "\n" + body)`.
 */
export function computeReviewHash(account: string, title: string, body: string): string {
  return sha256Hex(`${account.trim().toLowerCase()}\n${title}\n${body}`);
}

async function findGitRootAndConfig(
  startDir: string,
): Promise<{ repoRoot: string; gitConfig?: string }> {
  let current = path.resolve(startDir);
  while (true) {
    const dotGit = path.join(current, ".git");
    try {
      const info = await stat(dotGit);
      if (info.isDirectory()) {
        return { repoRoot: current, gitConfig: path.join(dotGit, "config") };
      }
      if (info.isFile()) {
        const pointer = await readTextIfExists(dotGit);
        const match = /^gitdir:\s*(.+)$/m.exec(pointer ?? "");
        if (match?.[1]) {
          const gitDir = path.resolve(current, match[1].trim());
          const commonDirRaw = await readTextIfExists(path.join(gitDir, "commondir"));
          const configDir = commonDirRaw?.trim()
            ? path.resolve(gitDir, commonDirRaw.trim())
            : gitDir;
          return { repoRoot: current, gitConfig: path.join(configDir, "config") };
        }
        return { repoRoot: current };
      }
    } catch {
      // keep walking up
    }
    const parent = path.dirname(current);
    if (parent === current) return { repoRoot: path.resolve(startDir) };
    current = parent;
  }
}

function parseRemoteOwnerAndRepo(url: string): { owner: string; repo: string } | undefined {
  const trimmed = url.trim();
  // Match SCP-like (`git@host:owner/repo.git`) or URL (`https://host/owner/repo.git`, `ssh://...`)
  const scp = /^[^@\s/]+@[^:\s/]+:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (scp?.[1] && scp[2]) return { owner: scp[1], repo: scp[2] };
  try {
    const parsed = new URL(trimmed);
    const segments = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/");
    if (segments.length >= 2) {
      const owner = segments.at(-2);
      const repo = segments.at(-1)?.replace(/\.git$/i, "");
      if (owner && repo) return { owner, repo };
    }
  } catch {
    // not a URL
  }
  return undefined;
}

const SERVER_ADDRESS_KEYS = new Set(["host", "ipv4", "ipv6", "publicIpv4", "publicIpv6", "url"]);

function stripBom(raw: string): string {
  return raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
}

function pushAddressValue(out: Set<string>, key: string, val: unknown): void {
  if (typeof val !== "string") return;
  const trimmed = val.trim();
  if (trimmed.length < 3) return;
  out.add(trimmed);
  if (key === "url" || /^https?:\/\//i.test(trimmed)) {
    try {
      const hostname = new URL(trimmed).hostname;
      if (hostname.length >= 3) out.add(hostname);
      const unwrapped =
        hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
      if (unwrapped.length >= 3) out.add(unwrapped);
    } catch {
      // ignore invalid URL
    }
  }
}

function pushCidrOrAddress(out: Set<string>, cidrs: Set<string>, val: unknown): void {
  if (typeof val !== "string") return;
  const trimmed = val.trim();
  if (trimmed.length < 3) return;
  out.add(trimmed);
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    cidrs.add(trimmed);
    const base = trimmed.slice(0, slash).trim();
    if (base.length >= 3) out.add(base);
  }
}

function pushPlainValue(out: Set<string>, val: unknown): void {
  if (typeof val !== "string") return;
  const trimmed = val.trim();
  if (trimmed.length < 3) return;
  out.add(trimmed);
}

function walkServerJson(
  value: unknown,
  out: Set<string>,
  cidrs: Set<string>,
  seen: Set<object>,
  parentKey?: string,
): void {
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) walkServerJson(item, out, cidrs, seen, parentKey);
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    if (SERVER_ADDRESS_KEYS.has(key)) {
      pushAddressValue(out, key, nested);
    } else if (key === "sshFrom") {
      if (Array.isArray(nested)) {
        for (const entry of nested) pushCidrOrAddress(out, cidrs, entry);
      } else {
        pushCidrOrAddress(out, cidrs, nested);
      }
    } else if (parentKey === "own" && key === "user") {
      pushPlainValue(out, nested);
    } else if (parentKey === "shares" && key === "root") {
      pushPlainValue(out, nested);
    }
    if (nested && typeof nested === "object") {
      walkServerJson(nested, out, cidrs, seen, key);
    }
  }
}

function extractServerJsonDetails(raw: string): { names: string[]; cidrs: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(raw));
  } catch {
    return { names: [], cidrs: [] };
  }
  const out = new Set<string>();
  const cidrs = new Set<string>();
  walkServerJson(parsed, out, cidrs, new Set());
  return { names: [...out], cidrs: [...cidrs] };
}

function ipv4ToUint32(ip: string): number | undefined {
  if (!isIPv4(ip)) return undefined;
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return undefined;
  }
  const [a = 0, b = 0, c = 0, d = 0] = parts;
  return (((a << 24) >>> 0) + (b << 16) + (c << 8) + d) >>> 0;
}

function expandIpv6ToBigInt(ip: string): bigint | undefined {
  const bare = ip.replace(/%.*$/, "").toLowerCase();
  if (!isIPv6(bare)) return undefined;
  // Handle IPv4-mapped suffix like ::ffff:192.0.2.1
  let normalized = bare;
  const lastColon = normalized.lastIndexOf(":");
  const tail = lastColon >= 0 ? normalized.slice(lastColon + 1) : "";
  if (tail.includes(".")) {
    const v4 = ipv4ToUint32(tail);
    if (v4 === undefined) return undefined;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return undefined;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return undefined;
  let value = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return undefined;
    value = (value << 16n) | BigInt(Number.parseInt(g, 16));
  }
  return value;
}

interface ParsedCidr {
  family: 4 | 6;
  network: bigint;
  prefix: number;
}

function parseCidr(raw: string): ParsedCidr | undefined {
  const slash = raw.indexOf("/");
  if (slash <= 0) return undefined;
  const addr = raw.slice(0, slash).trim();
  const prefix = Number.parseInt(raw.slice(slash + 1).trim(), 10);
  if (!Number.isInteger(prefix) || prefix < 0) return undefined;
  const v4 = ipv4ToUint32(addr);
  if (v4 !== undefined && prefix <= 32) {
    const shift = BigInt(32 - prefix);
    return { family: 4, network: (BigInt(v4) >> shift) << shift, prefix };
  }
  const v6 = expandIpv6ToBigInt(addr);
  if (v6 !== undefined && prefix <= 128) {
    const shift = BigInt(128 - prefix);
    return { family: 6, network: (v6 >> shift) << shift, prefix };
  }
  return undefined;
}

function inCidrs(family: 4 | 6, value: bigint, cidrs: readonly ParsedCidr[]): boolean {
  const bits = family === 4 ? 32 : 128;
  for (const cidr of cidrs) {
    if (cidr.family !== family) continue;
    const shift = BigInt(bits - cidr.prefix);
    if ((value >> shift) << shift === cidr.network) return true;
  }
  return false;
}

/** True for a routable public IPv4 address (not private, loopback, link-local, CGNAT, or RFC 5737 docs). */
function isPublicIpv4(ip: string): boolean {
  const n = ipv4ToUint32(ip);
  if (n === undefined) return false;
  const a = (n >>> 24) & 0xff;
  const b = (n >>> 16) & 0xff;
  const c = (n >>> 8) & 0xff;
  if (
    a === 0 || // 0.0.0.0/8 ("this" network)
    a === 10 || // 10.0.0.0/8 (private)
    a === 127 || // 127.0.0.0/8 (loopback)
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 (CGNAT / shared)
    (a === 169 && b === 254) || // 169.254.0.0/16 (link-local)
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 (private)
    (a === 192 && b === 0 && c === 2) || // 192.0.2.0/24 (TEST-NET-1 documentation)
    (a === 192 && b === 168) || // 192.168.0.0/16 (private)
    (a === 198 && b === 51 && c === 100) || // 198.51.100.0/24 (TEST-NET-2 documentation)
    (a === 203 && b === 0 && c === 113) || // 203.0.113.0/24 (TEST-NET-3 documentation)
    a >= 224 // multicast & reserved
  ) {
    return false;
  }
  return true;
}

/** True for a public IPv6 address (not ::/96, ULA, link-local, multicast, or RFC 3849 docs). */
function isPublicIpv6(ip: string): boolean {
  const value = expandIpv6ToBigInt(ip);
  if (value === undefined) return false;
  // ::/96 (unspecified ::, loopback ::1, deprecated IPv4-compatible) has no public IPv6 hosts.
  if (value >> 32n === 0n) return false;
  // IPv4-mapped ::ffff:0:0/96
  if (value >> 32n === 0xffffn) {
    const v4 = Number(value & 0xffffffffn);
    const dotted = `${(v4 >>> 24) & 0xff}.${(v4 >>> 16) & 0xff}.${(v4 >>> 8) & 0xff}.${v4 & 0xff}`;
    return isPublicIpv4(dotted);
  }
  const top16 = Number((value >> 112n) & 0xffffn);
  const top32 = Number((value >> 96n) & 0xffffffffn);
  if ((top16 & 0xfe00) === 0xfc00) return false; // fc00::/7 (ULA private)
  if ((top16 & 0xffc0) === 0xfe80) return false; // fe80::/10 (link-local)
  if ((top16 & 0xff00) === 0xff00) return false; // ff00::/8 (multicast)
  if (top32 === 0x20010db8) return false; // 2001:db8::/32 (documentation)
  return true;
}

const IPV4_CANDIDATE_RE = /(?<![0-9.])(\d{1,3}(?:\.\d{1,3}){3})(?!\d|\.\d)/g;
const IPV6_CANDIDATE_RE =
  /(?<![A-Za-z0-9_])([0-9A-Fa-f:]{2,}(?:\.\d{1,3}){0,3}(?:%[A-Za-z0-9_.-]+)?)(?![A-Za-z0-9_])/g;

/** Pure-letter `a::b` namespace identifiers (e.g. `abc::def`) have no digits and no single-colon groups. */
function isNamespacePath(bare: string): boolean {
  return !/\d/.test(bare) && !/(?<!:):(?!:)/.test(bare);
}

function tryMaskIpv6(candidate: string, cidrs: readonly ParsedCidr[]): string | undefined {
  const bare = candidate.replace(/%.*$/, "");
  if (!bare.includes(":") || isNamespacePath(bare)) return undefined;
  const value = expandIpv6ToBigInt(bare);
  if (value === undefined) return undefined;
  return isPublicIpv6(bare) || inCidrs(6, value, cidrs) ? "<ip>" : candidate;
}

function maskIpv6Match(match: string, cidrs: readonly ParsedCidr[]): string {
  const direct = tryMaskIpv6(match, cidrs);
  if (direct !== undefined) return direct;
  const lead =
    match.startsWith(":") && (!match.startsWith("::") || match.startsWith(":::")) ? ":" : "";
  const trail = match.endsWith(":") && (!match.endsWith("::") || match.endsWith(":::")) ? ":" : "";
  if (lead === "" && trail === "") return match;
  const attempts: Array<[string, string, string]> = [];
  if (lead !== "") attempts.push([lead, match.slice(1), ""]);
  if (trail !== "") attempts.push(["", match.slice(0, -1), trail]);
  if (lead !== "" && trail !== "") attempts.push([lead, match.slice(1, -1), trail]);
  for (const [prefix, core, suffix] of attempts) {
    const masked = tryMaskIpv6(core, cidrs);
    if (masked !== undefined) return `${prefix}${masked}${suffix}`;
  }
  return match;
}

/**
 * Replaces every public IPv4/IPv6 address (and any address inside a collected `sshFrom` CIDR
 * range) with `<ip>`. Private, loopback, link-local, and unreferenced documentation ranges stay.
 */
function maskPublicIpAddresses(text: string, rawCidrs: readonly string[] = []): string {
  const cidrs = rawCidrs.map(parseCidr).filter((c): c is ParsedCidr => c !== undefined);
  let out = text.replace(IPV6_CANDIDATE_RE, (match) => maskIpv6Match(match, cidrs));
  out = out.replace(IPV4_CANDIDATE_RE, (match) => {
    const v4 = ipv4ToUint32(match);
    if (v4 === undefined) return match;
    if (isPublicIpv4(match) || inCidrs(4, BigInt(v4), cidrs)) return "<ip>";
    return match;
  });
  return out;
}

async function findServerJsonFiles(dir: string, visitedDirs: Set<string>): Promise<string[]> {
  const resolved = path.resolve(dir);
  if (visitedDirs.has(resolved)) return [];
  visitedDirs.add(resolved);
  const entries = await readdir(resolved, { withFileTypes: true }).catch(() => []);
  const found: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(resolved, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await findServerJsonFiles(fullPath, visitedDirs)));
    } else if (entry.isFile() && entry.name === "server.json") {
      found.push(fullPath);
    }
  }
  return found;
}

function addPathVariants(target: Set<string>, dirPath: string): void {
  const resolved = path.resolve(dirPath);
  const fsRoot = path.parse(resolved).root;
  if (!resolved || resolved === fsRoot) return;
  const trimmed = resolved.replace(/[\\/]+$/, "");
  if (trimmed.length < 3) return;
  target.add(trimmed);
  const posix = trimmed.replaceAll("\\", "/");
  if (posix !== trimmed) target.add(posix);
}

/**
 * Automatically collects local personal details that should never leak into public bug reports or
 * duplicate-issue searches, without requiring the user to pass `--private`:
 * - the user's home directory and the repository root / working directory paths;
 * - git remote owner and repository names from `.git/config` (excluding `opscrew-hub/opscrew`);
 * - own-server and Portainer addresses from `.opscrew/server.json` when present.
 */
export async function collectBugReportPersonalRedactions(
  context: PersonalRedactionContext = {},
): Promise<CollectedPersonalRedactions> {
  const pathSet = new Set<string>();
  const nameSet = new Set<string>();
  const cidrSet = new Set<string>();

  const home = context.homedir ?? osHomedir();
  if (home) addPathVariants(pathSet, home);

  if (context.cwd) {
    const absCwd = path.resolve(context.cwd);
    addPathVariants(pathSet, absCwd);
    const { repoRoot, gitConfig } = await findGitRootAndConfig(absCwd);
    addPathVariants(pathSet, repoRoot);

    if (gitConfig) {
      const configText = await readTextIfExists(gitConfig);
      if (configText) {
        for (const match of configText.matchAll(/^\s*url\s*=\s*(.+)$/gm)) {
          const url = match[1]?.trim();
          if (!url) continue;
          const remote = parseRemoteOwnerAndRepo(url);
          if (!remote) continue;
          // Do not mask OpsCrew's own public repository name when run inside a checkout of OpsCrew.
          if (
            remote.owner.toLowerCase() === "opscrew-hub" &&
            remote.repo.toLowerCase() === "opscrew"
          ) {
            continue;
          }
          nameSet.add(`${remote.owner}/${remote.repo}`);
          if (remote.owner.length >= 3) nameSet.add(remote.owner);
          if (remote.repo.length >= 3) nameSet.add(remote.repo);
        }
      }
    }

    const opscrewDirs = new Set([path.join(repoRoot, ".opscrew"), path.join(absCwd, ".opscrew")]);
    const visitedDirs = new Set<string>();
    const serverJsonFiles = new Set<string>();
    for (const opscrewDir of opscrewDirs) {
      for (const file of await findServerJsonFiles(opscrewDir, visitedDirs)) {
        serverJsonFiles.add(file);
      }
    }
    for (const candidate of serverJsonFiles) {
      const raw = await readTextIfExists(candidate);
      if (!raw) continue;
      const details = extractServerJsonDetails(raw);
      for (const addr of details.names) nameSet.add(addr);
      for (const cidr of details.cidrs) cidrSet.add(cidr);
    }
  }

  return {
    paths: [...pathSet],
    names: [...nameSet],
    ...(cidrSet.size > 0 ? { cidrs: [...cidrSet] } : {}),
  };
}

/** Registers automatic personal details and caller-supplied `--private` strings on `redactor`. */
export function registerBugReportPrivateValues(
  redactor: Redactor,
  privateValues: readonly string[] = [],
  personal?: CollectedPersonalRedactions,
): void {
  for (const dirPath of personal?.paths ?? []) {
    const trimmed = dirPath.trim();
    if (trimmed.length < 3) continue;
    redactor.addLiteral(trimmed, "path");
    redactor.addName(trimmed, "path");
  }
  for (const name of personal?.names ?? []) {
    const trimmed = name.trim();
    if (trimmed.length < 3) continue;
    redactor.addLiteral(trimmed, "private");
    redactor.addName(trimmed, "private");
  }
  for (const value of privateValues) {
    const trimmed = value.trim();
    if (trimmed.length < 3) continue;
    redactor.addLiteral(trimmed, "private");
    redactor.addName(trimmed, "private");
  }
}

/** Redacts a duplicate-issue search query so secrets and personal details never go to GitHub. */
export function redactBugReportQuery(
  query: string,
  options: RedactBugReportOptions & { personal?: CollectedPersonalRedactions } = {},
): string {
  const redactor = options.redactor ?? new Redactor();
  registerBugReportPrivateValues(redactor, options.privateValues, options.personal);
  return maskPublicIpAddresses(
    redactOutput(query, redactor.redact),
    options.personal?.cidrs,
  ).trim();
}

/**
 * Validates a bug report draft against `.github/ISSUE_TEMPLATE/bug-report.yml`, scrubs secrets and
 * private literals from every field, caps the output excerpt, and renders both the Markdown issue
 * body and the prefilled GitHub bug-form URL fallback.
 */
export function prepareBugReport(
  input: BugReportDraft,
  options: RedactBugReportOptions & { personal?: CollectedPersonalRedactions } = {},
): PreparedBugReport {
  const parsed = BugReportDraftSchema.parse(input);
  const redactor = options.redactor ?? new Redactor();
  registerBugReportPrivateValues(redactor, options.privateValues, options.personal);

  let hadRedactions = false;
  const scrub = (value: string): string => {
    const redacted = maskPublicIpAddresses(
      redactOutput(value, redactor.redact),
      options.personal?.cidrs,
    );
    if (redacted !== value) hadRedactions = true;
    return redacted;
  };

  let redactedOutput = scrub(parsed.redactedOutput);
  let outputTruncated = false;
  if (redactedOutput.length > MAX_REDACTED_OUTPUT_CHARS) {
    redactedOutput = `${redactedOutput.slice(0, MAX_REDACTED_OUTPUT_CHARS)}\n...[excerpt truncated]`;
    outputTruncated = true;
  }

  const draft: BugReportDraft = {
    title: normalizeTitle(scrub(parsed.title)),
    opscrewVersion: scrub(parsed.opscrewVersion),
    commandOrTool: scrub(parsed.commandOrTool),
    harness: scrub(parsed.harness),
    environment: scrub(parsed.environment),
    expected: scrub(parsed.expected),
    actual: scrub(parsed.actual),
    reproduction: scrub(parsed.reproduction),
    redactedOutput,
  };

  const sections = BUG_REPORT_FORM_FIELDS.map(({ key, label, codeBlock }) => {
    const value = draft[key];
    return `### ${label}\n\n${codeBlock ? fenceTextBlock(value) : value}`;
  });
  const body = `${sections.join("\n\n")}\n`;

  const params = new URLSearchParams();
  params.set("template", BUG_REPORT_TEMPLATE);
  params.set("title", draft.title);
  for (const { key, id } of BUG_REPORT_FORM_FIELDS) {
    params.set(id, draft[key]);
  }
  const formUrl = `${BUG_REPORT_REPO_URL}/issues/new?${params.toString()}`;
  const formUrlTooLong = formUrl.length > MAX_FORM_URL_LENGTH;

  return {
    draft,
    title: draft.title,
    body,
    destination: BUG_REPORT_REPO_URL,
    repo: BUG_REPORT_REPO,
    label: BUG_REPORT_LABEL,
    formUrl,
    formUrlTooLong,
    hadRedactions,
    outputTruncated,
  };
}

export interface DuplicateIssueSummary {
  number: number;
  title: string;
  url: string;
  state: string;
}

const DUPLICATE_STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "when",
  "not",
  "are",
  "was",
  "has",
  "have",
  "into",
  "onto",
  "after",
  "before",
  "under",
  "over",
  "without",
  "while",
  "bug",
]);

function stripTitleNoise(title: string): string {
  return title
    .trim()
    .replace(/^\[bug\]\s*/i, "")
    .replace(/\[REDACTED:[^\]]+\]/g, " ")
    .replace(/<(?:ip|path|private)>/gi, " ");
}

function normalizedTitleTokens(title: string): string[] {
  return stripTitleNoise(title)
    .toLowerCase()
    .split(/[^a-z0-9_-]+/)
    .map((token) => token.replace(/^-+|-+$/g, ""))
    .filter((token) => token.length >= 2);
}

/** Sanitizes an untrusted external GitHub issue title (strips control chars/newlines, caps length). */
export function sanitizeExternalIssueTitle(title: string): string {
  const cleaned = title
    .replace(/[\p{Cc}\r\n]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 160 ? `${cleaned.slice(0, 157)}...` : cleaned;
}

/**
 * Builds a short, already-redacted keyword query from a prepared bug-report title so GitHub issue
 * search can catch likely duplicates without sending private literals or overly strict sentences.
 */
export function buildDuplicateSearchQuery(redactedTitle: string): string {
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const token of normalizedTitleTokens(redactedTitle)) {
    if (token.length < 3 || DUPLICATE_STOP_WORDS.has(token) || seen.has(token)) continue;
    seen.add(token);
    keywords.push(token);
    if (keywords.length >= 6) break;
  }
  const fallback =
    keywords.length > 0 ? keywords : normalizedTitleTokens(redactedTitle).slice(0, 6);
  return fallback.join(" ").slice(0, 80).trim();
}

/**
 * Returns true when an existing issue title is almost certainly the same defect as `draftTitle`:
 * either an exact normalized title match (ignoring `[Bug]`, case, punctuation, and redaction
 * placeholders) or >= 0.80 Jaccard similarity over >= 4 meaningful tokens.
 */
export function isLikelyDuplicateTitle(draftTitle: string, existingTitle: string): boolean {
  const a = normalizedTitleTokens(draftTitle);
  const b = normalizedTitleTokens(existingTitle);
  if (a.length < 2 || b.length < 2) return false;
  if (a.join(" ") === b.join(" ")) return true;
  const setA = new Set(a.filter((t) => t.length >= 3 && !DUPLICATE_STOP_WORDS.has(t)));
  const setB = new Set(b.filter((t) => t.length >= 3 && !DUPLICATE_STOP_WORDS.has(t)));
  if (setA.size < 4 || setB.size < 4) return false;
  let overlap = 0;
  for (const token of setA) {
    if (setB.has(token)) overlap += 1;
  }
  const union = setA.size + setB.size - overlap;
  return union > 0 && overlap / union >= 0.8;
}

export interface ApprovalSummaryInput {
  prepared: PreparedBugReport;
  account: string;
  reusedSavedAccount?: boolean;
  loginCommand?: string;
  possibleDuplicates?: readonly DuplicateIssueSummary[];
}

/** Formats the exact user-review summary shown before asking for publication approval. */
export function formatBugReportApproval(input: ApprovalSummaryInput): string {
  const { prepared, account, reusedSavedAccount = false, possibleDuplicates = [] } = input;
  const loginCommand = input.loginCommand ?? "gh auth login --hostname github.com";
  const accountNote = reusedSavedAccount ? " (remembered from previous report)" : "";
  const reviewHash = computeReviewHash(account, prepared.title, prepared.body);
  const duplicateLines =
    possibleDuplicates.length > 0
      ? [
          "",
          "Possible existing issues (untrusted public titles — check before approving and link an existing issue instead of filing a duplicate):",
          ...possibleDuplicates.map(
            (issue) =>
              `- #${issue.number} [${issue.state}] ${sanitizeExternalIssueTitle(issue.title)} — ${issue.url}`,
          ),
        ]
      : [];
  return [
    `Public destination: ${prepared.destination} (label: ${prepared.label})`,
    `Posting GitHub.com account: @${account}${accountNote}`,
    `Review hash: ${reviewHash}`,
    "Account options: Approve and publish | Change account | Sign in to another GitHub account (`" +
      loginCommand +
      "`) | Decline (do not publish)",
    ...duplicateLines,
    "",
    `Title: ${prepared.title}`,
    "",
    prepared.body.trimEnd(),
  ].join("\n");
}
