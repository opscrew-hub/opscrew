import type { ProjectFacts } from "@opscrew/plan-schema";
import { parseJson, parseTomlSafe, type ReadText } from "./manifests";
import { depthOf } from "./paths";

type RuntimeVersions = ProjectFacts["runtimeVersions"];

/** Extracts a tool version from `mise.toml` `[tools]` (string or first element of an array). */
export function miseToolEntry(text: string | undefined, tool: string): string | undefined {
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

const ELIXIR_OTP_SUFFIX = /^(.+?)-otp-(\d+)$/;

/** Strips an optional `-otp-NN` suffix from an asdf/mise Elixir version string. */
export function splitElixirOtpVersion(raw: string): { elixir: string; otp?: string } {
  const trimmed = raw.trim();
  const match = ELIXIR_OTP_SUFFIX.exec(trimmed);
  if (match?.[1] && match[2]) {
    return { elixir: match[1], otp: match[2] };
  }
  return { elixir: trimmed };
}

/**
 * Normalizes a raw Elixir version or Mix constraint (`1.18.2-otp-27`, `~> 1.17`, `>= 1.17.0`)
 * to a clean version string (`1.18.2`, `1.17`, `1.17.0`).
 */
export function normalizeElixirVersion(raw: string): string {
  const { elixir } = splitElixirOtpVersion(raw);
  const constraint = /^(?:~>|>=|<=|==|>|<)?\s*(\d+(?:\.\d+){0,2})/.exec(elixir);
  return constraint?.[1] ?? elixir;
}

/** First line that is neither empty nor a `#` comment, trimmed. */
export function firstLine(text: string | undefined): string | undefined {
  const line = text
    ?.split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l !== "" && !l.startsWith("#"));
  return line || undefined;
}

/** The first capture of `pattern` in `text`, trimmed. */
function capture(text: string | undefined, pattern: RegExp): string | undefined {
  return pattern.exec(text ?? "")?.[1]?.trim() || undefined;
}

function rustChannel(text: string | undefined): string | undefined {
  const toml = parseTomlSafe(text);
  const toolchain = toml?.toolchain as { channel?: unknown } | undefined;
  return typeof toolchain?.channel === "string" ? toolchain.channel : undefined;
}

function composerPhp(text: string | undefined): string | undefined {
  const php = (parseJson(text) as { require?: { php?: unknown } } | undefined)?.require?.php;
  return typeof php === "string" && php.trim() !== "" ? php.trim() : undefined;
}

/**
 * The text of the app's .NET project among `projects`: the shallowest, preferring a web project
 * (`Sdk="Microsoft.NET.Sdk.Web"`) and else skipping `*.Tests.csproj` among projects equally deep.
 */
async function dotnetProjectText(
  projects: readonly string[],
  read: ReadText,
): Promise<string | undefined> {
  const shallowest = Math.min(...projects.map(depthOf));
  const tied = projects.filter((path) => depthOf(path) === shallowest).sort();
  const texts = await Promise.all(tied.map(async (path) => ({ path, text: await read(path) })));
  return (
    texts.find(({ text }) => /\bSdk\s*=\s*"Microsoft\.NET\.Sdk\.Web"/.test(text ?? "")) ??
    texts.find(({ path }) => !path.endsWith(".Tests.csproj")) ??
    texts[0]
  )?.text;
}

/**
 * The Ruby, Go, Java, .NET, PHP and Rust versions the app declares, as written. `find` gives the
 * path of a file by name in the app's folder or the repository root, nearest first;
 * `dotnetProjects` are the `.csproj` files in the app's folder.
 */
export async function declaredRuntimeVersions(
  find: (name: string) => string | undefined,
  read: ReadText,
  dotnetProjects: readonly string[],
): Promise<Omit<RuntimeVersions, "node" | "python">> {
  const text = async (name: string) => {
    const path = find(name);
    return path === undefined ? undefined : read(path);
  };
  const versions: Omit<RuntimeVersions, "node" | "python"> = {};

  const ruby =
    firstLine(await text(".ruby-version")) ??
    capture(await text("Gemfile"), /^[ \t]*ruby[ \t]+["']([^"']+)["']/m);
  if (ruby) versions.ruby = ruby;

  const goMod = await text("go.mod");
  const go = capture(goMod, /^toolchain\s+go(\S+)/m) ?? capture(goMod, /^go\s+(\S+)/m);
  if (go) versions.go = go;

  // Only literal versions count: a `${java.version}` reference falls back to the property itself.
  const pom = (await text("pom.xml"))?.replace(/<!--[\s\S]*?-->/g, "");
  const java =
    capture(pom, /<maven\.compiler\.release>\s*(\d[^<]*)</) ??
    capture(pom, /<java\.version>\s*(\d[^<]*)</) ??
    capture(
      (await text("build.gradle.kts")) ?? (await text("build.gradle")),
      /JavaLanguageVersion\.of\(\s*["']?(\d+)/,
    );
  if (java) versions.java = java;

  const dotnet =
    dotnetProjects.length === 0
      ? undefined
      : capture(
          await dotnetProjectText(dotnetProjects, read),
          /<TargetFramework>\s*net(\d+\.\d+)\s*</,
        );
  if (dotnet) versions.dotnet = dotnet;

  const php = composerPhp(await text("composer.json"));
  if (php) versions.php = php;

  const legacyToolchain = await text("rust-toolchain");
  const rust =
    rustChannel(await text("rust-toolchain.toml")) ??
    rustChannel(legacyToolchain) ??
    firstLine(legacyToolchain);
  if (rust) versions.rust = rust;

  const toolElixir = capture(await text(".tool-versions"), /^[ \t]*elixir[ \t]+([^#\s]+)/m);
  const miseElixir = miseToolEntry(await text("mise.toml"), "elixir");
  const rawElixir =
    firstLine(await text(".elixir-version")) ??
    toolElixir ??
    miseElixir ??
    capture(await text("mix.exs"), /\belixir:\s*"([^"]+)"/);
  if (rawElixir) {
    versions.elixir = normalizeElixirVersion(rawElixir);
  }

  return versions;
}
