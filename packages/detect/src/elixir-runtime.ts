import { join } from "node:path";
import { readTextIfExists } from "@opscrew/core";
import { normalizeAppDir } from "./app-dir";
import { listProjectFiles } from "./files";
import { parseTomlSafe, readUnits } from "./manifests";
import { basenameRel, isWithin, joinRel, relativeTo, sortStrings } from "./paths";
import { firstLine } from "./runtime-versions";

/** HTTP server adapter for Phoenix or Plug applications (feature 087). */
export type ElixirHttpServer = "bandit" | "plug_cowboy";

/** Asset build tools declared in a Phoenix/Elixir app (feature 087). */
export type ElixirAssetTool = "esbuild" | "tailwind";

/** The Elixir version an app declares, and where. */
export interface ElixirVersionSignal {
  /** As written, without asdf/mise `-otp-NN` suffix (e.g. `1.18.2` or `~> 1.17`). */
  version: string;
  /** `1.18` when `version` is an exact version (`1.18` or `1.18.2`); absent for a constraint. */
  minor?: string;
  from: ".elixir-version" | ".tool-versions" | "mise.toml" | "mix.exs";
  /** The file it is in, repo-relative. */
  file: string;
}

/** The Erlang/OTP version an app declares, and where. */
export interface OtpVersionSignal {
  /** As written (e.g. `27.2` or `27`). */
  version: string;
  /** `27` when `version` starts with a numeric major version. */
  major?: string;
  from: ".erlang-version" | ".tool-versions" | "mise.toml";
  /** The file it is in, repo-relative. */
  file: string;
}

/**
 * What decides how OpsCrew builds and runs an Elixir / Phoenix app (feature 087):
 * Mix project & lockfile presence, OTP app name, Phoenix / LiveView, HTTP server adapter
 * (`bandit` vs `plug_cowboy`), Ecto & release migration module, Oban background jobs,
 * asset build tools (`esbuild`, `tailwind`), and Elixir / OTP version signals.
 */
export interface ElixirRuntimeSignals {
  /** True when a `mix.exs` was found in `appDir` (or the repository root). */
  mixProject: boolean;
  /** True when `mix.lock` sits next to `mix.exs`. */
  hasMixLock: boolean;
  /** OTP application name from `app: :<name>` in `mix.exs`. */
  appName?: string;
  /** True when `phoenix` is a production dependency. */
  phoenix: boolean;
  /** True when `phoenix_live_view` is a production dependency. */
  liveView: boolean;
  /** Production HTTP server adapter: `bandit` or `plug_cowboy`. */
  httpServer?: ElixirHttpServer;
  /** True when `ecto` or `ecto_sql` is a production dependency. */
  ecto: boolean;
  /** True when `ecto_sql` is a production dependency. */
  ectoSql: boolean;
  /** Release migration module (e.g. `MyApp.Release`) when `release.ex` under `lib/` defines `migrate`. */
  releaseModule?: string;
  /** True when `application.ex` under `lib/` starts `Ecto.Migrator` at startup. */
  migrationsAtStartup: boolean;
  /** True when `oban` is a production dependency. */
  oban: boolean;
  /** Asset build tools declared in `mix.exs` / `mix.lock`, sorted. */
  assetTools: ElixirAssetTool[];
  /** True when `mix.exs` defines an `"assets.deploy"` alias. */
  hasAssetsDeploy: boolean;
  /** Declared Elixir version: `.elixir-version`, else `.tool-versions`, else `mise.toml`, else `mix.exs`. */
  elixir?: ElixirVersionSignal;
  /** Declared Erlang/OTP version: `.erlang-version`, else `.tool-versions`, else `mise.toml`. */
  otp?: OtpVersionSignal;
}

const EXACT_MINOR = /^(\d+\.\d+)(?:\.\d+)?$/;
const OTP_MAJOR = /^(\d+)(?:\.\d+)*$/;
const ELIXIR_OTP_SUFFIX = /^(.+?)-otp-(\d+)$/;

/** Parses locked package names from `mix.lock` (`"pkg": {:hex, ...}` or `"pkg": {:git, ...}`). */
export function parseMixLock(text: string): Set<string> {
  const packages = new Set<string>();
  for (const match of text.matchAll(/^[ \t]*"([a-z][a-z0-9_]*)"\s*:\s*\{/gm)) {
    if (match[1]) packages.add(match[1]);
  }
  return packages;
}

/** Strips an optional `-otp-NN` suffix from an asdf/mise Elixir version string. */
export function splitElixirOtpVersion(raw: string): { elixir: string; otp?: string } {
  const trimmed = raw.trim();
  const match = ELIXIR_OTP_SUFFIX.exec(trimmed);
  if (match?.[1] && match[2]) {
    return { elixir: match[1], otp: match[2] };
  }
  return { elixir: trimmed };
}

function elixirSignal(
  raw: string,
  from: ElixirVersionSignal["from"],
  file: string,
): ElixirVersionSignal {
  const { elixir } = splitElixirOtpVersion(raw);
  const minor = EXACT_MINOR.exec(elixir)?.[1];
  return { version: elixir, ...(minor ? { minor } : {}), from, file };
}

function otpSignal(raw: string, from: OtpVersionSignal["from"], file: string): OtpVersionSignal {
  const version = raw.trim();
  const major = OTP_MAJOR.exec(version)?.[1];
  return { version, ...(major ? { major } : {}), from, file };
}

function toolVersionsEntry(text: string | undefined, tool: string): string | undefined {
  if (!text) return undefined;
  const pattern = new RegExp(`^[ \\t]*${tool}[ \\t]+([^#\\s]+)`, "m");
  return pattern.exec(text)?.[1]?.trim() || undefined;
}

function miseToolEntry(text: string | undefined, tool: string): string | undefined {
  const data = parseTomlSafe(text);
  const tools = data?.tools as Record<string, unknown> | undefined;
  if (!tools || typeof tools !== "object") return undefined;
  const value = tools[tool];
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  if (Array.isArray(value) && typeof value[0] === "string" && value[0].trim() !== "") {
    return value[0].trim();
  }
  return undefined;
}

async function detectHttpServer(
  prodDeps: ReadonlySet<string>,
  folder: string,
  read: (file: string) => Promise<string | undefined>,
): Promise<ElixirHttpServer | undefined> {
  const hasBandit = prodDeps.has("bandit");
  const hasCowboy = prodDeps.has("plug_cowboy");
  if (hasBandit && !hasCowboy) return "bandit";
  if (hasCowboy && !hasBandit) return "plug_cowboy";
  if (hasBandit && hasCowboy) {
    const config =
      (await read(joinRel(folder, "config/config.exs"))) ??
      (await read(joinRel(folder, "config/runtime.exs"))) ??
      "";
    if (/\bPhoenix\.Endpoint\.Cowboy2Adapter\b/.test(config)) return "plug_cowboy";
    return "bandit";
  }
  return undefined;
}

/**
 * Detects Elixir / Phoenix runtime signals ({@link ElixirRuntimeSignals}) for the app in `appDir`
 * (repo-relative, default the repository root).
 */
export async function detectElixirRuntime(
  root: string,
  appDir = ".",
): Promise<ElixirRuntimeSignals> {
  const dir = normalizeAppDir(appDir);
  const read = (file: string) => readTextIfExists(join(root, ...file.split("/")));
  const signals: ElixirRuntimeSignals = {
    mixProject: false,
    hasMixLock: false,
    phoenix: false,
    liveView: false,
    ecto: false,
    ectoSql: false,
    migrationsAtStartup: false,
    oban: false,
    assetTools: [],
    hasAssetsDeploy: false,
  };

  const folders = dir === "." ? ["."] : [dir, "."];
  let folder: string | undefined;
  let mixText: string | undefined;
  for (const candidate of folders) {
    const text = await read(joinRel(candidate, "mix.exs"));
    if (text !== undefined) {
      folder = candidate;
      mixText = text;
      break;
    }
  }
  if (folder === undefined || mixText === undefined) return signals;

  signals.mixProject = true;
  const mixPath = joinRel(folder, "mix.exs");
  const appName = /\bapp:\s*:([a-z][a-z0-9_]*)/.exec(mixText)?.[1];
  if (appName) signals.appName = appName;

  const lockText = await read(joinRel(folder, "mix.lock"));
  signals.hasMixLock = lockText !== undefined;
  const locked = lockText === undefined ? new Set<string>() : parseMixLock(lockText);

  const [unit] = await readUnits([mixPath], read);
  const directProd = new Set(
    (unit?.dependencies ?? [])
      .filter((dep) => dep.ecosystem === "hex" && !dep.dev)
      .map((dep) => dep.name),
  );
  const directDev = new Set(
    (unit?.dependencies ?? [])
      .filter((dep) => dep.ecosystem === "hex" && dep.dev)
      .map((dep) => dep.name),
  );
  const prodDeps = new Set(directProd);
  for (const pkg of locked) {
    if (!directDev.has(pkg)) prodDeps.add(pkg);
  }

  signals.phoenix = prodDeps.has("phoenix");
  signals.liveView = prodDeps.has("phoenix_live_view");
  signals.ectoSql = prodDeps.has("ecto_sql");
  signals.ecto = signals.ectoSql || prodDeps.has("ecto");
  signals.oban = prodDeps.has("oban");

  const httpServer = await detectHttpServer(prodDeps, folder, read);
  if (httpServer) signals.httpServer = httpServer;

  const assets = new Set<ElixirAssetTool>();
  if (directProd.has("esbuild") || directDev.has("esbuild") || locked.has("esbuild")) {
    assets.add("esbuild");
  }
  if (directProd.has("tailwind") || directDev.has("tailwind") || locked.has("tailwind")) {
    assets.add("tailwind");
  }
  signals.assetTools = sortStrings(assets) as ElixirAssetTool[];
  signals.hasAssetsDeploy = /["']assets\.deploy["']\s*:/.test(mixText);

  // Release migration module & startup Ecto.Migrator check.
  if (signals.ecto) {
    const listed = await listProjectFiles(root);
    const libFiles = listed.files
      .filter((file) => isWithin(folder, file))
      .filter((file) => /^lib\/.+\.ex$/.test(relativeTo(folder, file)));

    for (const file of libFiles.filter((f) => basenameRel(f) === "application.ex")) {
      const content = (await read(file)) ?? "";
      if (/\bEcto\.Migrator\b/.test(content)) {
        signals.migrationsAtStartup = true;
        break;
      }
    }
    for (const file of libFiles.filter((f) => basenameRel(f) === "release.ex").sort()) {
      const content = (await read(file)) ?? "";
      const mod = /\bdefmodule\s+([\w.]+\.Release)\s+do\b/.exec(content)?.[1];
      if (mod && /\bdef\s+migrate\b/.test(content)) {
        signals.releaseModule = mod;
        break;
      }
    }
  }

  // Version resolution: .elixir-version / .erlang-version > .tool-versions > mise.toml > mix.exs
  const findInFolders = async (
    name: string,
  ): Promise<{ file: string; text: string } | undefined> => {
    for (const candidate of folders) {
      const file = joinRel(candidate, name);
      const text = await read(file);
      if (text !== undefined) return { file, text };
    }
    return undefined;
  };

  const elixirVersionFile = await findInFolders(".elixir-version");
  const erlangVersionFile = await findInFolders(".erlang-version");
  const toolVersionsFile = await findInFolders(".tool-versions");
  const miseFile = await findInFolders("mise.toml");

  const toolElixir = toolVersionsEntry(toolVersionsFile?.text, "elixir");
  const toolErlang = toolVersionsEntry(toolVersionsFile?.text, "erlang");
  const miseElixir = miseToolEntry(miseFile?.text, "elixir");
  const miseErlang = miseToolEntry(miseFile?.text, "erlang");

  const fromElixirFile = firstLine(elixirVersionFile?.text);
  if (fromElixirFile && elixirVersionFile) {
    signals.elixir = elixirSignal(fromElixirFile, ".elixir-version", elixirVersionFile.file);
  } else if (toolElixir && toolVersionsFile) {
    signals.elixir = elixirSignal(toolElixir, ".tool-versions", toolVersionsFile.file);
  } else if (miseElixir && miseFile) {
    signals.elixir = elixirSignal(miseElixir, "mise.toml", miseFile.file);
  } else {
    const mixElixir = /\belixir:\s*"([^"]+)"/.exec(mixText)?.[1]?.trim();
    if (mixElixir) {
      signals.elixir = elixirSignal(mixElixir, "mix.exs", mixPath);
    }
  }

  const fromErlangFile = firstLine(erlangVersionFile?.text);
  if (fromErlangFile && erlangVersionFile) {
    signals.otp = otpSignal(fromErlangFile, ".erlang-version", erlangVersionFile.file);
  } else if (toolErlang && toolVersionsFile) {
    signals.otp = otpSignal(toolErlang, ".tool-versions", toolVersionsFile.file);
  } else if (toolElixir && toolVersionsFile && splitElixirOtpVersion(toolElixir).otp) {
    signals.otp = otpSignal(
      splitElixirOtpVersion(toolElixir).otp as string,
      ".tool-versions",
      toolVersionsFile.file,
    );
  } else if (miseErlang && miseFile) {
    signals.otp = otpSignal(miseErlang, "mise.toml", miseFile.file);
  } else if (miseElixir && miseFile && splitElixirOtpVersion(miseElixir).otp) {
    signals.otp = otpSignal(
      splitElixirOtpVersion(miseElixir).otp as string,
      "mise.toml",
      miseFile.file,
    );
  }

  return signals;
}
