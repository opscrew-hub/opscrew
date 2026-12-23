import type { GitPlatformRemote } from "@opscrew/contracts";
import { OpsCrewError, webHostOf } from "@opscrew/core";

/** Azure DevOps Services' one host; legacy `{org}.visualstudio.com` remotes are read as it (D12). */
export const AZURE_DEVOPS_SERVICES_HOST = "dev.azure.com";

const SERVICES_SSH_HOSTS = new Set(["ssh.dev.azure.com", "vs-ssh.visualstudio.com"]);
const VISUALSTUDIO_SUFFIX = ".visualstudio.com";

/** A slash, a backslash or a control character: never part of a name, only hidden in an escape. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses.
const NOT_IN_A_NAME = /[/\\\u0000-\u001f\u007f-\u009f]/;

/** The name `segment` spells, or `undefined` for one no project or repository can have. */
function decode(segment: string): string | undefined {
  try {
    const name = decodeURIComponent(segment);
    return NOT_IN_A_NAME.test(name) ? undefined : name;
  } catch {
    return undefined;
  }
}

function segmentsOf(path: string): string[] | undefined {
  const decoded = path.split("/").filter(Boolean).map(decode);
  return decoded.every((s): s is string => s !== undefined && s.trim() !== "")
    ? (decoded as string[])
    : undefined;
}

function remoteOf(host: string, owner: string[], repo: string): GitPlatformRemote {
  const joined = owner.join("/");
  return { host, owner: joined, repo, fullPath: `${joined}/${repo}` };
}

/** `v3/{org}/{project}/{repo}`, the SSH path of Azure DevOps Services (it has no `_git`). */
function servicesSsh(host: string, path: string): GitPlatformRemote | undefined {
  if (!SERVICES_SSH_HOSTS.has(host)) return undefined;
  const segments = segmentsOf(path);
  if (segments?.length !== 4 || segments[0] !== "v3") return undefined;
  const [, org, project, repo] = segments as [string, string, string, string];
  return remoteOf(AZURE_DEVOPS_SERVICES_HOST, [org, project], repo);
}

/** The collection (or organisation) path and project before `/_git/{repo}`, or `undefined`. */
function gitPath(path: string): { prefix: string[]; repo: string } | undefined {
  const segments = segmentsOf(path);
  if (!segments) return undefined;
  const at = segments.indexOf("_git");
  if (at < 0 || at !== segments.length - 2) return undefined;
  return { prefix: segments.slice(0, at), repo: segments[at + 1] as string };
}

/** The owner of a Server remote: `{collection path}/{project}`, `tfs/` kept (D11). */
function serverOwner(prefix: string[], repo: string): string[] {
  const tfs = prefix[0]?.toLowerCase() === "tfs" && prefix.length >= 2 ? 1 : 0;
  // `/{collection}/_git/{project}`: a repository named like its project.
  return prefix.length - tfs === 1 ? [...prefix, repo] : prefix;
}

/**
 * Parses an Azure Repos remote of Azure DevOps Services (`dev.azure.com`, legacy
 * `{org}.visualstudio.com`, SSH `ssh.dev.azure.com:v3`) or an Azure DevOps Server into a
 * {@link GitPlatformRemote}: owner `{org}/{project}` on Services, `{collection path}/{project}` on
 * Server. Services remotes all get host `dev.azure.com`. A Server remote over `http://` is refused,
 * since the token would cross the network in clear text (D13).
 */
export function parseAzureDevOpsRemote(
  url: string,
  env?: Record<string, string | undefined>,
): GitPlatformRemote | undefined {
  const trimmed = url.trim();
  const scp = /^(?:[^@:/\s]+@)?([a-z0-9.-]+):(v3\/\S+)$/i.exec(trimmed);
  if (scp) return servicesSsh((scp[1] as string).toLowerCase(), scp[2] as string);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  const scheme = parsed.protocol;
  if (scheme !== "https:" && scheme !== "http:" && scheme !== "ssh:") return undefined;
  const hostname = parsed.hostname.toLowerCase();
  if (scheme === "ssh:" && SERVICES_SSH_HOSTS.has(hostname)) {
    return servicesSsh(hostname, parsed.pathname);
  }
  const found = gitPath(parsed.pathname);
  if (!found) return undefined;
  const { prefix, repo } = found;
  if (hostname === AZURE_DEVOPS_SERVICES_HOST) {
    if (prefix.length < 1 || prefix.length > 2) return undefined;
    return remoteOf(
      AZURE_DEVOPS_SERVICES_HOST,
      prefix.length === 1 ? [...prefix, repo] : prefix,
      repo,
    );
  }
  if (hostname.endsWith(VISUALSTUDIO_SUFFIX)) {
    const org = hostname.slice(0, -VISUALSTUDIO_SUFFIX.length);
    if (org === "" || org.includes(".")) return undefined;
    const rest = prefix[0]?.toLowerCase() === "defaultcollection" ? prefix.slice(1) : prefix;
    if (rest.length > 1) return undefined;
    return remoteOf(AZURE_DEVOPS_SERVICES_HOST, [org, rest[0] ?? repo], repo);
  }
  if (prefix.length === 0) return undefined;
  if (scheme === "http:") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The Azure DevOps Server remote ${parsed.host} uses http://, so OpsCrew's token would cross the network in clear text.`,
      {
        hint: "Serve Azure DevOps Server over HTTPS and point origin at its https:// address (`git remote set-url origin https://…`), then run the command again.",
      },
    );
  }
  // An SSH remote's API is the server's HTTPS address, without the SSH port (D13).
  const host =
    scheme === "ssh:" ? webHostOf(hostname, env?.AZURE_DEVOPS_HOST) : parsed.host.toLowerCase();
  return remoteOf(host, serverOwner(prefix, repo), repo);
}

/** True for Azure DevOps Services (`dev.azure.com`), false for an Azure DevOps Server. */
export function isAzureDevOpsServices(remote: Pick<GitPlatformRemote, "host">): boolean {
  return remote.host === AZURE_DEVOPS_SERVICES_HOST;
}

/**
 * The REST API's base for a remote (D11): `https://dev.azure.com/{org}` on Services, and
 * `https://{host}/{owner without its project}` on Server; every path segment encoded. The project is
 * the owner's last segment.
 */
export function apiBase(remote: Pick<GitPlatformRemote, "host" | "owner">): string {
  const segments = remote.owner.split("/");
  const collection = isAzureDevOpsServices(remote) ? segments.slice(0, 1) : segments.slice(0, -1);
  return `https://${remote.host}/${collection.map(encodeURIComponent).join("/")}`;
}

/** The project of a remote: its owner's last segment. */
export function projectOf(remote: Pick<GitPlatformRemote, "owner">): string {
  return remote.owner.split("/").at(-1) as string;
}

/**
 * Which Azure DevOps a remote is on, and its coordinates, for init's check (spec 059 US1):
 * ` (Azure DevOps Services: organisation …, project …, repository …)`, or Server's collection.
 */
export function describeAzureDevOpsRemote(remote: GitPlatformRemote): string {
  const project = projectOf(remote);
  const above = remote.owner.slice(0, -project.length - 1);
  return isAzureDevOpsServices(remote)
    ? ` (Azure DevOps Services: organisation ${above}, project ${project}, repository ${remote.repo})`
    : ` (Azure DevOps Server: collection ${above}, project ${project}, repository ${remote.repo})`;
}
