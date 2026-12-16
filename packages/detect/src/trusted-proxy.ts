import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectFacts } from "@opscrew/plan-schema";

/**
 * Private and loopback CIDR ranges used by OpsCrew's shared edge reverse proxy (`Caddy`, `nginx`,
 * `OpenLiteSpeed`) and `kamal-proxy` on Docker bridge networks. Never use wildcard `"*"`.
 * Note: uses `127.0.0.0/8` (not `127.0.0.1/8`) because Python's `ipaddress.ip_network` rejects
 * host bits set in CIDR strings.
 */
export const SAFE_TRUSTED_PROXY_CIDRS = [
  "127.0.0.0/8",
  "::1/128",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "fc00::/7",
] as const;

export const EXPRESS_SAFE_TRUST_PROXY = '["loopback", "uniquelocal"]';
export const UVICORN_SAFE_FORWARDED_ALLOW_IPS = SAFE_TRUSTED_PROXY_CIDRS.join(",");

export type TrustedProxyFramework = "express" | "laravel" | "django" | "uvicorn";
export type TrustedProxyState = "missing" | "safe" | "unsafe-wildcard";

export interface TrustedProxyFinding {
  framework: TrustedProxyFramework;
  /** Repo-relative POSIX path to inspect or adapt. */
  path: string;
  state: TrustedProxyState;
  /** Short plain-English detail of the detected state. */
  detail: string;
}

export interface DetectTrustedProxyOptions {
  /** Pre-selected main Django settings file from `collectCodeChangeSignals`, if already found. */
  djangoSettingsPath?: string;
}

export const MAX_SOURCE_FILES = 5_000;
export const TEST_FILE = /(?:^|\/)(?:__tests__|tests?|e2e|cypress)\/|\.(?:test|spec)\.[^/]+$/;
export const DJANGO_SETTINGS = /(?:^|\/)settings(?:\/[^/]+)?\.py$/;
const JS_SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const PY_SOURCE = /\.py$/;
const UVICORN_CLI = /\buvicorn\b|UvicornWorker\b/i;
const PYTHON_DIRECT_START =
  /^\s*(?:cd\s+\S+\s*&&\s*)?(?:python3?|uv\s+run\s+python3?|poetry\s+run\s+python3?)\s+/i;

export function isRootDir(dir: string): boolean {
  return dir === "." || dir === "" || dir === "./";
}

export function isInDir(dir: string, file: string): boolean {
  return isRootDir(dir) || file.startsWith(`${dir}/`);
}

export function pathDepth(file: string): number {
  return file.split("/").length;
}

/** True when `filePath`'s basename is `Dockerfile` or starts with `Dockerfile.`. */
export function isDockerfilePath(filePath: string): boolean {
  const base = filePath.split("/").at(-1) ?? filePath;
  return base === "Dockerfile" || base.startsWith("Dockerfile.");
}

/** True when a comma-separated uvicorn `forwarded_allow_ips` value contains a wildcard `*` entry. */
function hasUvicornWildcard(value: string): boolean {
  return value.split(",").some(
    (part) =>
      part
        .trim()
        .replace(/^["']|["']$/g, "")
        .trim() === "*",
  );
}

/**
 * Replaces comments with spaces while preserving newlines (1:1 line correspondence) and skipping
 * string literals, so both single-line (`//`, `#`) and multi-line (`/* ... *\/`) commented-out
 * calls are ignored.
 */
export function stripComments(content: string, style: "js" | "php" | "hash"): string {
  const out: string[] = [];
  const len = content.length;
  let i = 0;
  let quote: string | undefined;
  let escaped = false;
  let inBlock = false;

  while (i < len) {
    const ch = content[i] as string;
    const next = content[i + 1];

    if (inBlock) {
      if (ch === "*" && next === "/") {
        out.push("  ");
        inBlock = false;
        i += 2;
      } else {
        out.push(ch === "\n" ? "\n" : " ");
        i++;
      }
      continue;
    }

    if (quote !== undefined) {
      out.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = undefined;
      }
      i++;
      continue;
    }

    if (ch === '"' || ch === "'" || (style === "js" && ch === "`")) {
      quote = ch;
      out.push(ch);
      i++;
      continue;
    }

    if ((style === "js" || style === "php") && ch === "/" && next === "*") {
      inBlock = true;
      out.push("  ");
      i += 2;
      continue;
    }

    if (
      ((style === "js" || style === "php") && ch === "/" && next === "/") ||
      ((style === "php" || style === "hash") && ch === "#")
    ) {
      while (i < len && content[i] !== "\n") {
        out.push(" ");
        i++;
      }
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join("");
}

/**
 * Extracts the balanced argument text inside `(...)` starting at `openParenIndex`, respecting
 * quoted string literals. Returns `undefined` if parentheses are unbalanced.
 */
export function extractBalancedParenArgs(
  source: string,
  openParenIndex: number,
): { args: string; endIndex: number; hasNestedParens: boolean } | undefined {
  if (source[openParenIndex] !== "(") return undefined;
  let depth = 0;
  let quote: string | undefined;
  let escaped = false;
  let hasNestedParens = false;
  for (let i = openParenIndex; i < source.length; i++) {
    const ch = source[i];
    if (quote !== undefined) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      depth++;
      if (depth > 1) hasNestedParens = true;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) {
        return {
          args: source.slice(openParenIndex + 1, i),
          endIndex: i,
          hasNestedParens,
        };
      }
    }
  }
  return undefined;
}

/** Joins `\`-continued Dockerfile lines into logical instructions. */
function joinDockerfileContinuations(content: string): string {
  return content.replace(/\\[ \t]*\r?\n[ \t]*/g, " ");
}

/**
 * Extracts `--forwarded-allow-ips` values from a command string (including unquoted comma lists
 * and JSON-escaped `\"...\"` values inside `sh -c`), and reports if any `--forwarded-allow-ips`
 * flag had an unreadable value so callers fail closed.
 */
function extractForwardedAllowIpsFlags(command: string): {
  values: string[];
  hasUnreadable: boolean;
} {
  const totalFlags = [...command.matchAll(/--forwarded-allow-ips\b/g)].length;
  if (totalFlags === 0) return { values: [], hasUnreadable: false };
  const matches = [
    ...command.matchAll(
      /--forwarded-allow-ips(?:=|\s+|"\s*,\s*)(?:\\"([^"]+)\\"|"(?!\s*,)([^"]+)"|'([^']+)'|([^\s"'\]\\]+))/g,
    ),
  ];
  const values = matches.map((m) => m[1] ?? m[2] ?? m[3] ?? m[4] ?? "").filter((v) => v !== "");
  return { values, hasUnreadable: values.length < totalFlags };
}

/**
 * Inspects a uvicorn CLI start command (e.g. from Procfile / package scripts) for wildcard
 * `--forwarded-allow-ips`, unreadable `--forwarded-allow-ips`, or `--no-proxy-headers`.
 */
export function inspectUvicornStartCommand(
  startCommand: string,
): { state: TrustedProxyState; detail: string } | undefined {
  if (!UVICORN_CLI.test(startCommand)) return undefined;
  const { values, hasUnreadable } = extractForwardedAllowIpsFlags(startCommand);
  if (values.some((v) => hasUvicornWildcard(v))) {
    return {
      state: "unsafe-wildcard",
      detail: 'start command passes wildcard "*" to --forwarded-allow-ips',
    };
  }
  if (hasUnreadable) {
    return {
      state: "unsafe-wildcard",
      detail: "start command passes a dynamic or unreadable --forwarded-allow-ips flag",
    };
  }
  if (/--no-proxy-headers\b/.test(startCommand)) {
    return {
      state: "missing",
      detail: "start command disables uvicorn proxy headers with --no-proxy-headers",
    };
  }
  return undefined;
}

function hasFramework(facts: ProjectFacts, name: string): boolean {
  return facts.frameworks.some((f) => f.name.toLowerCase() === name);
}

/** Recognizes safe literal Express `trust proxy` values (number, non-wildcard string, or string array). */
const EXPRESS_SAFE_LITERAL =
  /^(?:\d+|(["'`])[^"'`*]+\1|\[\s*(?:(["'`])[^"'`*]+\2(?:\s*,\s*(["'`])[^"'`*]+\3)*\s*,?\s*)?\])$/;

/** Inspects an Express source file for `trust proxy` configuration across every active call. */
export function inspectExpressTrustedProxy(
  content: string,
): { state: TrustedProxyState; detail: string } | undefined {
  const active = stripComments(content, "js");
  if (!/\bexpress\(\s*\)/.test(active)) return undefined;

  // Explicit unsafe wildcard form: app.enable("trust proxy")
  if (/\.enable\(\s*["'`]trust proxy["'`]\s*\)/.test(active)) {
    return {
      state: "unsafe-wildcard",
      detail: 'calls enable("trust proxy"), which trusts any upstream proxy (equivalent to "*")',
    };
  }

  const callStarts = [...active.matchAll(/\.set\s*\(/g)];
  const rawValues: string[] = [];
  for (const match of callStarts) {
    const openIdx = match.index + match[0].length - 1;
    const extracted = extractBalancedParenArgs(active, openIdx);
    if (!extracted) continue;
    const argMatch = /^\s*["'`]trust proxy["'`]\s*,\s*([\s\S]+)$/.exec(extracted.args);
    if (!argMatch?.[1]) continue;
    rawValues.push(argMatch[1].trim());
  }

  if (rawValues.length === 0) {
    return {
      state: "missing",
      detail: 'creates an Express app without setting "trust proxy"',
    };
  }

  let safeValue: string | undefined;
  for (const rawValue of rawValues) {
    if (/^true\b/.test(rawValue) || /["'`]\s*\*\s*["'`]/.test(rawValue)) {
      return {
        state: "unsafe-wildcard",
        detail: `sets "trust proxy" to ${rawValue}, which trusts all proxies and allows X-Forwarded-For spoofing`,
      };
    }
    if (/^false\b/.test(rawValue)) {
      continue;
    }
    if (!EXPRESS_SAFE_LITERAL.test(rawValue)) {
      const summary = rawValue.includes("\n")
        ? "a multi-line or non-literal expression"
        : `a dynamic expression (${rawValue})`;
      return {
        state: "unsafe-wildcard",
        detail: `sets "trust proxy" to ${summary} that OpsCrew cannot verify as private-only`,
      };
    }
    safeValue = rawValue.replace(/\s+/g, " ");
  }

  if (safeValue === undefined) {
    return {
      state: "missing",
      detail: 'sets "trust proxy" to false',
    };
  }
  return {
    state: "safe",
    detail: `already configures "trust proxy" (${safeValue})`,
  };
}

/** Inspects a Laravel `bootstrap/app.php` or `app/Http/Middleware/TrustProxies.php` file. */
export function inspectLaravelTrustedProxy(
  filePath: string,
  content: string,
): { state: TrustedProxyState; detail: string } | undefined {
  const active = stripComments(content, "php");

  if (filePath.endsWith("bootstrap/app.php")) {
    const calls = [...active.matchAll(/->trustProxies\(([^)]*)\)/gs)];
    if (calls.length === 0) {
      if (!/->withMiddleware\s*\(/.test(active)) return undefined;
      return {
        state: "missing",
        detail: "bootstrap/app.php does not call $middleware->trustProxies(at: ...)",
      };
    }
    let hasSafe = false;
    for (const call of calls) {
      const args = call[1] ?? "";
      if (/['"]\*{1,2}['"]/.test(args)) {
        return {
          state: "unsafe-wildcard",
          detail: "bootstrap/app.php trusts wildcard '*'/'**' proxies in trustProxies()",
        };
      }
      if (!/\bat\s*:\s*null\b/i.test(args) && !/\bat\s*:\s*\[\s*\]/.test(args)) {
        hasSafe = true;
      }
    }
    if (!hasSafe) {
      return {
        state: "missing",
        detail: "bootstrap/app.php sets trustProxies(at: null/[])",
      };
    }
    return {
      state: "safe",
      detail: "bootstrap/app.php already configures non-wildcard trustProxies()",
    };
  }

  if (filePath.endsWith("app/Http/Middleware/TrustProxies.php")) {
    const prop = /protected\s+\$proxies(?:\s*=\s*([^;]+))?\s*;/s.exec(active);
    if (!prop) {
      return {
        state: "missing",
        detail: "TrustProxies.php does not set $proxies",
      };
    }
    const val = prop[1]?.trim();
    if (!val || /^null$/i.test(val) || /^\[\s*\]$/.test(val)) {
      return {
        state: "missing",
        detail: "TrustProxies.php leaves $proxies unset or empty",
      };
    }
    if (/['"]\*{1,2}['"]/.test(val)) {
      return {
        state: "unsafe-wildcard",
        detail: "TrustProxies.php sets $proxies to wildcard '*'/'**'",
      };
    }
    return {
      state: "safe",
      detail: "TrustProxies.php already configures non-wildcard $proxies",
    };
  }

  return undefined;
}

/** Inspects a Django settings module for `SECURE_PROXY_SSL_HEADER`. */
export function inspectDjangoTrustedProxy(content: string): {
  state: TrustedProxyState;
  detail: string;
} {
  const active = stripComments(content, "hash");
  const match = /^[ \t]*SECURE_PROXY_SSL_HEADER[ \t]*=[ \t]*(.+)$/m.exec(active);
  if (!match?.[1]) {
    return {
      state: "missing",
      detail: "Django settings do not define SECURE_PROXY_SSL_HEADER",
    };
  }
  const value = match[1].trim();
  if (/^None\b/.test(value)) {
    return {
      state: "missing",
      detail: "Django settings set SECURE_PROXY_SSL_HEADER = None",
    };
  }
  return {
    state: "safe",
    detail: `Django settings already configure SECURE_PROXY_SSL_HEADER = ${value}`,
  };
}

/** Recognizes a Python string literal or list-of-strings literal for `forwarded_allow_ips`. */
const PY_FORWARDED_STRING = /^forwarded_allow_ips\s*=\s*(["'])([^"']*)\1\s*(?:,|$)/;
const PY_FORWARDED_LIST =
  /^forwarded_allow_ips\s*=\s*\[\s*((?:["'][^"']*["'](?:\s*,\s*["'][^"']*["'])*\s*,?\s*)?)\]\s*(?:,|$)/;

/** Inspects a Python file (`uvicorn.run(...)`) or Dockerfile (`uvicorn` / `UvicornWorker`) for uvicorn proxy trust. */
export function inspectUvicornTrustedProxy(
  filePath: string,
  content: string,
): { state: TrustedProxyState; detail: string } | undefined {
  if (isDockerfilePath(filePath)) {
    const joined = joinDockerfileContinuations(stripComments(content, "hash"));
    const runtimeLines = [...joined.matchAll(/^[ \t]*(?:CMD|ENTRYPOINT)[ \t]+.*$/gim)].map(
      (m) => m[0],
    );
    if (!runtimeLines.some((line) => UVICORN_CLI.test(line))) return undefined;

    const envMatches = [
      ...joined.matchAll(
        /^[ \t]*ENV[ \t]+FORWARDED_ALLOW_IPS(?:[ \t]*=[ \t]*|[ \t]+)(?:"([^"]+)"|'([^']+)'|(\S+))/gim,
      ),
    ];
    const flagResults = runtimeLines.map(extractForwardedAllowIpsFlags);
    const flagValues = flagResults.flatMap((r) => r.values);
    const hasUnreadableFlag = flagResults.some((r) => r.hasUnreadable);
    const values = [...envMatches.map((m) => m[1] ?? m[2] ?? m[3] ?? ""), ...flagValues].filter(
      (v) => v !== "",
    );
    const disabled = runtimeLines.some((line) => /--no-proxy-headers\b/.test(line));

    if (values.some((v) => hasUvicornWildcard(v))) {
      return {
        state: "unsafe-wildcard",
        detail: `${filePath} runs uvicorn with wildcard "*" forwarded_allow_ips`,
      };
    }
    if (hasUnreadableFlag) {
      return {
        state: "unsafe-wildcard",
        detail: `${filePath} passes a dynamic or unreadable --forwarded-allow-ips flag`,
      };
    }
    if (disabled) {
      return {
        state: "missing",
        detail: `${filePath} disables uvicorn proxy headers with --no-proxy-headers`,
      };
    }
    if (values.length > 0) {
      return {
        state: "safe",
        detail: `${filePath} already restricts uvicorn forwarded_allow_ips`,
      };
    }
    return {
      state: "missing",
      detail: `${filePath} runs uvicorn without FORWARDED_ALLOW_IPS for Docker proxy ranges`,
    };
  }

  if (PY_SOURCE.test(filePath)) {
    const active = stripComments(content, "hash");
    const callStarts = [...active.matchAll(/\buvicorn\.run\s*\(/g)];
    if (callStarts.length === 0) return undefined;

    let sawSafe = false;
    let sawDisabled = false;
    for (const match of callStarts) {
      const openIdx = match.index + match[0].length - 1;
      const extracted = extractBalancedParenArgs(active, openIdx);
      if (!extracted) continue;
      const args = extracted.args;
      const fwdStart = /\bforwarded_allow_ips\s*=/.exec(args);
      if (fwdStart !== null) {
        const tail = args.slice(fwdStart.index);
        const strArg = PY_FORWARDED_STRING.exec(tail);
        const listArg = PY_FORWARDED_LIST.exec(tail);
        if (strArg?.[2] !== undefined) {
          if (hasUvicornWildcard(strArg[2])) {
            return {
              state: "unsafe-wildcard",
              detail: `${filePath} calls uvicorn.run() with wildcard "*" in forwarded_allow_ips`,
            };
          }
          if (strArg[2].trim() !== "") sawSafe = true;
        } else if (listArg?.[1] !== undefined) {
          if (hasUvicornWildcard(listArg[1])) {
            return {
              state: "unsafe-wildcard",
              detail: `${filePath} calls uvicorn.run() with wildcard "*" in forwarded_allow_ips`,
            };
          }
          if (listArg[1].trim() !== "") sawSafe = true;
        } else {
          return {
            state: "unsafe-wildcard",
            detail: `${filePath} passes a non-literal forwarded_allow_ips expression in uvicorn.run() that OpsCrew cannot verify as private-only`,
          };
        }
      }
      if (/proxy_headers\s*=\s*False\b/.test(args)) {
        sawDisabled = true;
      }
    }
    if (sawDisabled) {
      return {
        state: "missing",
        detail: `${filePath} calls uvicorn.run() with proxy_headers=False`,
      };
    }
    if (sawSafe) {
      return {
        state: "safe",
        detail: `${filePath} already sets non-wildcard forwarded_allow_ips in uvicorn.run()`,
      };
    }
    return {
      state: "missing",
      detail: `${filePath} calls uvicorn.run() without forwarded_allow_ips`,
    };
  }

  return undefined;
}

/**
 * Inspects the repository for trusted-proxy configuration across Express, Laravel, Django, and
 * uvicorn (FastAPI). Returns at most one finding per detected framework so `design` and `adapt`
 * can either skip safe configs, add private/Docker proxy trust, or replace unsafe wildcard `"*"`.
 */
export async function detectTrustedProxy(
  root: string,
  facts: ProjectFacts,
  files: readonly string[],
  options: DetectTrustedProxyOptions = {},
): Promise<TrustedProxyFinding[]> {
  if (facts.appKind === "static-spa") return [];

  const appDir = facts.appDir.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "") || ".";
  const appFiles = files
    .filter((f) => isInDir(appDir, f) && !TEST_FILE.test(f))
    .sort((a, b) => pathDepth(a) - pathDepth(b) || (a < b ? -1 : 1));
  const read = (file: string) => readFile(join(root, ...file.split("/")), "utf8").catch(() => "");
  const findings: TrustedProxyFinding[] = [];

  // 1. Express (capped at MAX_SOURCE_FILES)
  if (hasFramework(facts, "express")) {
    const jsFiles = appFiles
      .filter((f) => JS_SOURCE.test(f) && !/\.d\.ts$/.test(f))
      .slice(0, MAX_SOURCE_FILES);
    for (const file of jsFiles) {
      const result = inspectExpressTrustedProxy(await read(file));
      if (result) {
        findings.push({ framework: "express", path: file, ...result });
        break;
      }
    }
  }

  // 2. Laravel: check Laravel 11+ bootstrap/app.php first; fall back to Laravel 10 TrustProxies.php
  // when bootstrap/app.php uses the classic `$app = new Application(...)` layout.
  if (hasFramework(facts, "laravel")) {
    const bootstrapApp = appFiles.find((f) => f.endsWith("bootstrap/app.php"));
    const legacyMiddleware = appFiles.find((f) =>
      f.endsWith("app/Http/Middleware/TrustProxies.php"),
    );
    let laravelFinding: TrustedProxyFinding | undefined;
    if (bootstrapApp) {
      const result = inspectLaravelTrustedProxy(bootstrapApp, await read(bootstrapApp));
      if (result) laravelFinding = { framework: "laravel", path: bootstrapApp, ...result };
    }
    if (!laravelFinding && legacyMiddleware) {
      const result = inspectLaravelTrustedProxy(legacyMiddleware, await read(legacyMiddleware));
      if (result) laravelFinding = { framework: "laravel", path: legacyMiddleware, ...result };
    }
    if (laravelFinding) findings.push(laravelFinding);
  }

  // 3. Django (uses `signals.djangoSettings.path` supplied by `collectCodeChangeSignals`)
  if (hasFramework(facts, "django") && options.djangoSettingsPath !== undefined) {
    const settingsFiles = appFiles.filter((f) => DJANGO_SETTINGS.test(f));
    const main = options.djangoSettingsPath;
    let safeFound = false;
    for (const file of settingsFiles) {
      if (inspectDjangoTrustedProxy(await read(file)).state === "safe") {
        safeFound = true;
        break;
      }
    }
    if (safeFound) {
      findings.push({
        framework: "django",
        path: main,
        state: "safe",
        detail: "Django settings already configure SECURE_PROXY_SSL_HEADER",
      });
    } else {
      const result = inspectDjangoTrustedProxy(await read(main));
      findings.push({ framework: "django", path: main, ...result });
    }
  }

  // 4. uvicorn / FastAPI
  const startCmd = facts.build.startCommand;
  const usesUvicorn =
    hasFramework(facts, "fastapi") || (startCmd !== undefined && UVICORN_CLI.test(startCmd));
  if (usesUvicorn) {
    let found: TrustedProxyFinding | undefined;
    const dockerfile = facts.docker.dockerfile;
    const hasDockerfile = dockerfile !== undefined && files.includes(dockerfile);
    let dockerfileStartsUvicorn = false;
    if (hasDockerfile) {
      const dfResult = inspectUvicornTrustedProxy(dockerfile, await read(dockerfile));
      if (dfResult) {
        dockerfileStartsUvicorn = true;
        found = { framework: "uvicorn", path: dockerfile, ...dfResult };
      }
    }
    // Check explicit start commands (e.g. Procfile) for wildcard `--forwarded-allow-ips` or
    // `--no-proxy-headers`, which would override `ENV FORWARDED_ALLOW_IPS`.
    if (!found && startCmd !== undefined) {
      const startIssue = inspectUvicornStartCommand(startCmd);
      if (startIssue) {
        const procfile = appFiles.find((f) => f === "Procfile" || f.endsWith("/Procfile"));
        found = {
          framework: "uvicorn",
          path: procfile ?? "Procfile",
          ...startIssue,
        };
      }
    }
    const startsViaCli =
      dockerfileStartsUvicorn ||
      (startCmd !== undefined && UVICORN_CLI.test(startCmd)) ||
      (!hasDockerfile &&
        hasFramework(facts, "fastapi") &&
        (startCmd === undefined || !PYTHON_DIRECT_START.test(startCmd)));
    if (!found && !startsViaCli) {
      const pyFiles = appFiles.filter((f) => PY_SOURCE.test(f)).slice(0, MAX_SOURCE_FILES);
      for (const file of pyFiles) {
        const pyResult = inspectUvicornTrustedProxy(file, await read(file));
        if (pyResult) {
          found = { framework: "uvicorn", path: file, ...pyResult };
          break;
        }
      }
    }
    if (found) findings.push(found);
  }

  return findings;
}
