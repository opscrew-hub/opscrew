/** What detection reads from the app's own Dockerfile beyond its port. */
import { posix } from "node:path";

/** A Dockerfile's instructions, one per line: continuations joined, comments dropped. */
function instructionsOf(text: string): string[] {
  return text
    .replace(/\\\r?\n/g, " ")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

interface DockerfileStage {
  readonly image: string;
  readonly alias?: string;
  readonly lines: string[];
}

/**
 * The last stage of a Dockerfile together with any earlier stages it builds on via `FROM <alias>`,
 * returned in base-to-final order (so instructions apply in Docker's inheritance order).
 */
function finalStageChain(text: string): DockerfileStage[] {
  const stages: DockerfileStage[] = [];
  for (const line of instructionsOf(text)) {
    const from = /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (from) {
      const stage: DockerfileStage = { image: from[1] as string, lines: [] };
      stages.push(from[2] === undefined ? stage : { ...stage, alias: from[2].toLowerCase() });
    } else {
      stages.at(-1)?.lines.push(line);
    }
  }
  const reversed: DockerfileStage[] = [];
  for (let idx = stages.length - 1; idx >= 0; ) {
    const stage = stages[idx];
    if (stage === undefined) break;
    reversed.push(stage);
    const parent = stage.image.toLowerCase();
    let parentIdx = -1;
    for (let i = idx - 1; i >= 0; i--) {
      if (stages[i]?.alias === parent) {
        parentIdx = i;
        break;
      }
    }
    idx = parentIdx;
  }
  return reversed.reverse();
}

function workdirOfChain(chain: readonly DockerfileStage[]): string | undefined {
  let workdir: string | undefined;
  for (const stage of chain) {
    for (const line of stage.lines) {
      const match = /^WORKDIR\s+(.+)$/i.exec(line);
      if (!match) continue;
      const value = (match[1] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
      if (value.includes("$")) workdir = undefined;
      else if (value.startsWith("/")) workdir = value;
      else workdir = workdir === undefined ? undefined : posix.join(workdir, value);
    }
  }
  if (workdir === undefined) return undefined;
  const clean = posix.normalize(workdir).replace(/(.)\/+$/, "$1");
  return /\s/.test(clean) ? undefined : clean;
}

/**
 * The working directory of a Dockerfile's last stage, where the app runs in the image: its last
 * `WORKDIR` across the final stage and any parent stages it inherits from (`FROM <alias>`), with
 * relative `WORKDIR`s resolved against the one before them in that chain. Undefined when the chain
 * sets none, when a relative one has nothing in the chain to resolve against (it would follow the
 * base image's), or when the value holds a variable (`$APP_HOME`).
 */
export function dockerfileWorkdir(text: string): string | undefined {
  return workdirOfChain(finalStageChain(text));
}

/** Allowed characters for an absolute storage folder inside an image (matches Compose & seal). */
const IMAGE_STORAGE_DIR = /^\/[A-Za-z0-9._/-]+$/;
const SQLITE_ENV_NAME = /SQLITE|(?:^|_)DB_DIR(?:_|$)|(?:^|_)DATABASE_DIR(?:_|$)/i;
const FILES_ENV_NAME = /DATA_DIR|UPLOAD|ASSETS|MEDIA|STORAGE/i;
const URL_ENV_NAME = /_URL$/i;
const SQLITE_FILE_EXT = /\.(?:sqlite3?|db)$/i;

/**
 * Normalizes and validates a Dockerfile storage folder, rejecting `/`, `workdir`, any ancestor
 * containing `workdir`, `$`, `.` and `..`. Folders inside `workdir` are returned relative to
 * `workdir` (`posix.relative`) so repo-file checks apply.
 */
function normalizeImageFolder(raw: string, workdir: string | undefined): string | undefined {
  const trimmed = raw.trim().replace(/^(["'])(.*)\1$/, "$2");
  if (trimmed === "" || trimmed.includes("$") || /\s/.test(trimmed)) return undefined;
  let resolved: string;
  if (trimmed.startsWith("/")) resolved = trimmed;
  else if (workdir !== undefined) resolved = posix.join(workdir, trimmed);
  else return undefined;
  const clean = posix.normalize(resolved).replace(/\/+$/, "") || "/";
  if (
    clean === "/" ||
    (workdir !== undefined && (clean === workdir || workdir.startsWith(`${clean}/`)))
  ) {
    return undefined;
  }
  if (!IMAGE_STORAGE_DIR.test(clean)) return undefined;
  const parts = clean.split("/").filter(Boolean);
  if (parts.length === 0 || parts.some((part) => part === "." || part === "..")) return undefined;
  if (workdir !== undefined && clean.startsWith(`${workdir}/`)) {
    return posix.relative(workdir, clean);
  }
  return clean;
}

/** Parses `ENV KEY=VALUE ...` (possibly multiple pairs) or legacy `ENV KEY VALUE`. */
function parseDockerfileEnv(rest: string): [string, string][] {
  const pairs: [string, string][] = [];
  if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(rest)) {
    const legacy = /^([A-Za-z_][A-Za-z0-9_]*)\s+(.+)$/.exec(rest);
    if (legacy) pairs.push([legacy[1] as string, (legacy[2] as string).trim()]);
    return pairs;
  }
  const token = /([A-Za-z_][A-Za-z0-9_]*)=(?:"((?:\\.|[^"\\])*)"|'([^']*)'|(\S*))/g;
  for (const match of rest.matchAll(token)) {
    const key = match[1] as string;
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    pairs.push([key, value]);
  }
  return pairs;
}

/** Parses `VOLUME ["/a", "/b"]` (exec JSON array) or `VOLUME /a /b` (shell form). */
function parseDockerfileVolumes(rest: string): string[] {
  const trimmed = rest.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === "string");
      }
    } catch {
      return [];
    }
  }
  return trimmed.split(/\s+/).filter(Boolean);
}

/** Persistent data folders declared in the last stage of the app's own Dockerfile. */
export interface DockerfileStorage {
  /** Absolute folders from `ENV` names matching `SQLITE`, `DB_DIR` or `DATABASE_DIR`, in file order. */
  sqliteDirs: string[];
  /** Absolute folders from `VOLUME` or `ENV` names matching `DATA_DIR`, `UPLOAD`, `ASSETS`, `MEDIA` or `STORAGE`, in file order. */
  filesDirs: string[];
}

/**
 * Reads `VOLUME` and `ENV` instructions from the last stage (and any parent stages it inherits from
 * via `FROM <alias>`) of the user's Dockerfile to find absolute data folders kept outside (or
 * inside) the app folder. Returns each list deduplicated in file order, excluding `/` and the
 * stage's own `WORKDIR`.
 */
export function dockerfileStorage(text: string): DockerfileStorage {
  const chain = finalStageChain(text);
  const workdir = workdirOfChain(chain);
  const sqliteDirs: string[] = [];
  const filesDirs: string[] = [];
  const addUnique = (list: string[], folder: string | undefined) => {
    if (folder !== undefined && !list.includes(folder)) list.push(folder);
  };

  for (const stage of chain) {
    for (const line of stage.lines) {
      const volume = /^VOLUME\s+(.+)$/i.exec(line);
      if (volume) {
        for (const raw of parseDockerfileVolumes(volume[1] as string)) {
          addUnique(filesDirs, normalizeImageFolder(raw, workdir));
        }
        continue;
      }
      const env = /^ENV\s+(.+)$/i.exec(line);
      if (!env) continue;
      for (const [key, rawValue] of parseDockerfileEnv((env[1] as string).trim())) {
        if (URL_ENV_NAME.test(key)) continue;
        const unquoted = rawValue.trim().replace(/^(["'])(.*)\1$/, "$2");
        if (!unquoted.startsWith("/")) continue;
        if (SQLITE_ENV_NAME.test(key)) {
          const target = SQLITE_FILE_EXT.test(unquoted) ? posix.dirname(unquoted) : unquoted;
          addUnique(sqliteDirs, normalizeImageFolder(target, workdir));
        } else if (FILES_ENV_NAME.test(key)) {
          addUnique(filesDirs, normalizeImageFolder(unquoted, workdir));
        }
      }
    }
  }
  return { sqliteDirs, filesDirs };
}

/**
 * Base images whose server binary carries the file capability `cap_net_bind_service`, by the
 * image's repository name (its last path part), with that binary.
 */
const CAPABILITY_BINARIES: Readonly<Record<string, string>> = {
  frankenphp: "/usr/local/bin/frankenphp",
  caddy: "/usr/bin/caddy",
};

/**
 * The note for a Dockerfile (at `path`) whose last stage builds on an image that ships a binary
 * with a file capability (FrankenPHP's and Caddy's images, followed through stage aliases): the
 * app's container runs with `cap_drop: ALL` and no-new-privileges, under which the kernel refuses
 * to start such a binary. Undefined for other images, or when the stage drops the capability
 * (`setcap -r`, or a `cp` of the binary by its path).
 */
export function fileCapabilityNote(text: string, path: string): string | undefined {
  const chain = finalStageChain(text);
  const image = chain[0]?.image;
  if (image === undefined) return undefined;
  const repository = image.replace(/@.*$/, "").replace(/:[^/]*$/, "");
  const name = repository.split("/").at(-1)?.toLowerCase() ?? "";
  const binary = CAPABILITY_BINARIES[name];
  if (binary === undefined) return undefined;
  // Only a removal (`setcap -r`) or a copy of the binary itself drops it; `setcap …=+eip` adds it.
  const escaped = binary.replaceAll(".", "\\.");
  const dropped = new RegExp(`\\bsetcap\\s+(?:-\\S+\\s+)*-r\\b|\\bcp\\s+\\S*${escaped}\\b`);
  if (chain.some((stage) => stage.lines.some((line) => dropped.test(line)))) return undefined;
  const file = posix.basename(binary);
  return `${path} builds on ${repository}, whose ${file} binary (${binary}) carries the file capability cap_net_bind_service. OpsCrew runs the app's container with every capability dropped (cap_drop: ALL) and no-new-privileges, so the kernel refuses to start that binary ("operation not permitted") and the deploy fails its health check. Drop the capability in the Dockerfile, after the FROM line: \`RUN setcap -r ${binary}\` (where the image has setcap), or copy the binary over itself, which drops it: \`RUN cp ${binary} /tmp/${file} && mv /tmp/${file} ${binary}\`. The app then needs a port above 1024 (8080, say).`;
}

/** The user a Dockerfile's last stage runs as ({@link dockerfileUser}). */
export interface DockerfileUser {
  /** As `USER` gives it: a number or a name, without the group. */
  user: string;
  /** Its number, when `USER` is one or the Dockerfile says which it is. */
  uid?: number;
}

/** Users whose number is the same in every image that has them. */
const KNOWN_USERS: Readonly<Record<string, number>> = { root: 0, nobody: 65534, nonroot: 65532 };

/** The number `useradd` or `adduser` gives `name` in one of `chain`'s `RUN` lines. */
function createdUid(chain: readonly DockerfileStage[], name: string): number | undefined {
  for (const line of chain.flatMap((stage) => stage.lines)) {
    for (const command of line.replace(/^RUN\s+/i, "").split(/&&|\|\||;/)) {
      const words = command.trim().split(/\s+/);
      if (!words.some((word) => /(?:^|\/)(?:useradd|adduser)$/.test(word))) continue;
      const uid = /\s(?:--uid[=\s]\s*|-[a-zA-Z]*u\s*)(\d+)(?:\s|$)/.exec(command)?.[1];
      if (uid !== undefined && words.includes(name)) return Number(uid);
    }
  }
  return undefined;
}

/**
 * The user the app runs as in a Dockerfile's image: the last `USER` of its last stage and the
 * stages it builds on, with its number where the file says it. `undefined` without one (the base
 * image's user), or when it holds a variable.
 */
export function dockerfileUser(text: string): DockerfileUser | undefined {
  const chain = finalStageChain(text);
  const last = chain
    .flatMap((stage) => stage.lines)
    .map((line) => /^USER\s+(\S+)/i.exec(line)?.[1])
    .filter((value) => value !== undefined)
    .at(-1);
  if (last === undefined || last.includes("$")) return undefined;
  const user = last.replace(/^(["'])(.*)\1$/, "$2").split(":")[0] ?? "";
  if (/^\d+$/.test(user)) return { user, uid: Number(user) };
  const base = (chain[0]?.image ?? "").replace(/@.*$/, "").replace(/:[^/]*$/, "");
  const uid =
    createdUid(chain, user) ??
    KNOWN_USERS[user] ??
    (user === "node" && base.split("/").at(-1) === "node" ? 1000 : undefined);
  return uid === undefined ? { user } : { user, uid };
}

/**
 * The image a Dockerfile's last stage builds on (followed through stage aliases, with the defaults
 * of `ARG`s before the first `FROM`), and the last literal value its stages give the variable
 * `name` with `ENV`. Undefined without a `FROM`.
 */
export function dockerfileBase(
  text: string,
  name: string,
): { image: string; value?: string } | undefined {
  const chain = finalStageChain(text);
  const image = chain[0]?.image;
  if (image === undefined) return undefined;
  const args = new Map<string, string>();
  for (const line of instructionsOf(text)) {
    if (/^FROM\s/i.test(line)) break;
    const arg = /^ARG\s+(\w+)=["']?([^"'\s]+)/i.exec(line);
    if (arg?.[1] && arg[2]) args.set(arg[1], arg[2]);
  }
  const env = new RegExp(`^ENV\\s+(?:.*\\s)?${name}(?:=|\\s+)["']?([^"'\\s$]+)["']?(?:\\s|$)`, "i");
  const value = chain
    .flatMap((stage) => stage.lines)
    .map((line) => env.exec(line)?.[1])
    .findLast((found) => found !== undefined);
  return {
    image: image.replace(/\$\{(\w+)\}|\$(\w+)/g, (all, a, b) => args.get(a ?? b) ?? all),
    ...(value === undefined ? {} : { value }),
  };
}
