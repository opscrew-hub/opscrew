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

/**
 * The working directory of a Dockerfile's last stage, where the app runs in the image: its last
 * `WORKDIR`, a relative one resolved against the one before it in the same stage. Undefined when
 * the stage sets none, when a relative one has nothing in the stage to resolve against (it would
 * follow the base image's), or when the value holds a variable (`$APP_HOME`).
 */
export function dockerfileWorkdir(text: string): string | undefined {
  const instructions = instructionsOf(text);
  const lastFrom = instructions.findLastIndex((line) => /^FROM\s/i.test(line));
  let workdir: string | undefined;
  for (const line of instructions.slice(lastFrom + 1)) {
    const match = /^WORKDIR\s+(.+)$/i.exec(line);
    if (!match) continue;
    const value = (match[1] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
    if (value.includes("$")) workdir = undefined;
    else if (value.startsWith("/")) workdir = value;
    else workdir = workdir === undefined ? undefined : posix.join(workdir, value);
  }
  if (workdir === undefined) return undefined;
  const clean = posix.normalize(workdir).replace(/(.)\/+$/, "$1");
  return /\s/.test(clean) ? undefined : clean;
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
 * Reads `VOLUME` and `ENV` instructions from the last stage of the user's Dockerfile to find
 * absolute data folders kept outside (or inside) the app folder. Returns each list deduplicated
 * in file order, excluding `/` and the stage's own `WORKDIR`.
 */
export function dockerfileStorage(text: string): DockerfileStorage {
  const instructions = instructionsOf(text);
  const lastFrom = instructions.findLastIndex((line) => /^FROM\s/i.test(line));
  const workdir = dockerfileWorkdir(text);
  const sqliteDirs: string[] = [];
  const filesDirs: string[] = [];
  const addUnique = (list: string[], folder: string | undefined) => {
    if (folder !== undefined && !list.includes(folder)) list.push(folder);
  };

  for (const line of instructions.slice(lastFrom + 1)) {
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
  const stages: { image: string; alias?: string; lines: string[] }[] = [];
  for (const line of instructionsOf(text)) {
    const from = /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (from) {
      const stage = { image: from[1] as string, lines: [] };
      stages.push(from[2] === undefined ? stage : { ...stage, alias: from[2].toLowerCase() });
    } else {
      stages.at(-1)?.lines.push(line);
    }
  }
  // The last stage and the stages it builds on, by alias.
  const chain = [];
  for (let stage = stages.at(-1); stage !== undefined; ) {
    chain.push(stage);
    const image = stage.image.toLowerCase();
    stage = stages.slice(0, stages.indexOf(stage)).findLast((s) => s.alias === image);
  }
  const image = chain.at(-1)?.image;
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
