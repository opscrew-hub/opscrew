/**
 * Feature 087's Elixir / Phoenix runtime wiring in `design` (T8706):
 * - resolves `app.build.elixirVersion` and `app.build.otpVersion` from `--set build.*`,
 *   `opscrew/declared.yaml`, `opscrew/plan.yaml`, `runtime.version`, and `detectElixirRuntime`
 *   (treating `mix.exs` version as a floor clamped to `ELIXIR_VERSIONS`);
 * - validates Elixir/OTP compatibility (`ELIXIR_OTP_COMPAT`) and Mix Release renderability before
 *   anything is written;
 * - runs static Elixir/BEAM SecOps checks (`checkElixirRuntimeConfig`) over `config/prod.exs`,
 *   `config/runtime.exs`, `rel/vm.args*`, `rel/env.sh*`, and (for `own-dockerfile`) the user's
 *   Dockerfile, failing closed on `high` findings and warning on `medium` ones.
 */
import { join } from "node:path";
import { listText, OpsCrewError, orText, readTextIfExists } from "@opscrew/core";
import type { ElixirRuntimeSignals } from "@opscrew/detect";
import {
  ELIXIR_DEFAULT_OTP,
  type ElixirMinor,
  type OtpMajor,
  RUNTIME_DEFAULTS,
} from "@opscrew/iac-templates";
import {
  type AppBuild,
  AppBuildSchema,
  type DeployPlan,
  ELIXIR_BUILD_FIELDS,
  ELIXIR_OTP_COMPAT,
  ELIXIR_VERSIONS,
  type ElixirBuildField,
  type ImageBuilder,
  OTP_VERSIONS,
  type ProjectFacts,
} from "@opscrew/plan-schema";
import { checkElixirRuntimeConfig, type ElixirRuntimeFile } from "@opscrew/secops";
import { appDirOf, under } from "./code-changes";

/** The Elixir fields of `app.build` (`elixirVersion`, `otpVersion`), any of them set. */
export type ElixirSettings = Partial<Pick<AppBuild, ElixirBuildField>>;

/** Every Elixir build field, in schema order. */
const ELIXIR_FIELDS = Object.keys(ELIXIR_BUILD_FIELDS) as ElixirBuildField[];

/** The Elixir build fields `build` sets. */
export function elixirSettingsOf(
  build: Partial<Record<ElixirBuildField, unknown>> | undefined,
): ElixirSettings {
  const settings: Record<string, unknown> = {};
  for (const field of ELIXIR_FIELDS) {
    if (build?.[field] !== undefined) settings[field] = build[field];
  }
  return settings as ElixirSettings;
}

/** The Elixir `app.build` fields `opscrew design --set build.<field>=<value>` takes. */
export const ELIXIR_SET_FIELDS = [
  "elixirVersion",
  "otpVersion",
] as const satisfies readonly ElixirBuildField[];

const SET_FIELDS: ReadonlySet<string> = new Set(ELIXIR_SET_FIELDS);
const FIELD_BY_LOWER_NAME = new Map(ELIXIR_FIELDS.map((field) => [field.toLowerCase(), field]));

/** {@link elixirSetFlags}'s result. */
export interface ElixirSetFlags {
  /** The Elixir settings the `build.elixirVersion`/`build.otpVersion` flags give. */
  settings: ElixirSettings;
  /** The other flags, untouched. */
  rest: string[];
}

/**
 * Splits `opscrew design --set` flags into the Elixir settings (`build.elixirVersion=<v>`,
 * `build.otpVersion=<v>`, or `app.build.<field>=<v>`) and the rest.
 * @throws OpsCrewError `INVALID_INPUT` for malformed or invalid Elixir build flags.
 */
export function elixirSetFlags(flags: readonly string[] | undefined): ElixirSetFlags {
  const settings: Record<string, unknown> = {};
  const rest: string[] = [];
  const takes = `${listText(ELIXIR_SET_FIELDS.map((f) => `build.${f}`))}, as --set build.<setting>=<value>`;
  for (const flag of flags ?? []) {
    const at = flag.indexOf("=");
    const name = at < 0 ? flag : flag.slice(0, at);
    const written = /^(?:app\.)?build\.((?:elixir|otp)\w*)$/.exec(name)?.[1];
    const meant = FIELD_BY_LOWER_NAME.get(name.slice(name.lastIndexOf(".") + 1).toLowerCase());
    if (written === undefined && meant === undefined) {
      rest.push(flag);
      continue;
    }
    const field = written ?? "";
    if (!SET_FIELDS.has(field)) {
      const settable = meant !== undefined && SET_FIELDS.has(meant);
      throw new OpsCrewError(
        "INVALID_INPUT",
        settable
          ? `--set ${flag} is not how opscrew design takes an Elixir setting.`
          : `--set ${flag} names no Elixir setting opscrew design takes.`,
        {
          hint: settable ? `Write it as --set build.${meant}=<value>.` : `Use ${takes}.`,
        },
      );
    }
    const raw = at < 0 ? "" : flag.slice(at + 1).trim();
    if (raw === "") {
      throw new OpsCrewError("INVALID_INPUT", `--set build.${field} has no value.`, {
        hint: `Give it one, as --set build.${field}=<value>.`,
      });
    }
    const parsed = AppBuildSchema.shape[field as ElixirBuildField].safeParse(raw);
    if (!parsed.success) {
      const allowed =
        field === "elixirVersion"
          ? orText(ELIXIR_VERSIONS.map((v) => `"${v}"`))
          : orText(OTP_VERSIONS.map((v) => `"${v}"`));
      throw new OpsCrewError("INVALID_INPUT", `--set ${flag}: build.${field} takes ${allowed}.`, {
        hint: `Change the value of --set build.${field}, then run opscrew design again.`,
      });
    }
    settings[field] = parsed.data;
  }
  return { settings: settings as ElixirSettings, rest };
}

/** Parses `major.minor` from a version string (`1.18.2` -> `[1, 18]`), or `undefined`. */
function parseMinor(raw: string | undefined): [number, number] | undefined {
  const match = /^v?(\d+)\.(\d+)/.exec((raw ?? "").trim());
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2])];
}

function compareMinor(a: [number, number], b: [number, number]): number {
  return a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1];
}

const isElixirMinor = (value: string | undefined): value is ElixirMinor =>
  value !== undefined && (ELIXIR_VERSIONS as readonly string[]).includes(value);

const isOtpMajor = (value: string | undefined): value is OtpMajor =>
  value !== undefined && (OTP_VERSIONS as readonly string[]).includes(value);

/**
 * Clamps a `mix.exs` minimum version floor to `ELIXIR_VERSIONS`, keeping at least
 * `RUNTIME_DEFAULTS.elixir` when the floor is at or below the default (so standard `~> 1.14` /
 * `~> 1.15` Phoenix apps build on OpsCrew's default Elixir `1.18`, `~> 1.19` builds on `1.19`,
 * and `~> 1.20` clamps to `1.19` with `clampedAbove: true`).
 */
export function clampElixirMixFloor(raw: string | undefined): {
  elixir: ElixirMinor;
  clampedAbove: boolean;
} {
  const defaultMinor = RUNTIME_DEFAULTS.elixir;
  const floor = parseMinor(raw);
  if (floor === undefined) return { elixir: defaultMinor, clampedAbove: false };
  const defParts = parseMinor(defaultMinor) as [number, number];
  const minSupported = ELIXIR_VERSIONS[0];
  const maxSupported = ELIXIR_VERSIONS[ELIXIR_VERSIONS.length - 1] as ElixirMinor;
  const maxParts = parseMinor(maxSupported) as [number, number];

  if (compareMinor(floor, maxParts) > 0) {
    return { elixir: maxSupported, clampedAbove: true };
  }
  const target = compareMinor(floor, defParts) > 0 ? floor : defParts;
  const chosen =
    ELIXIR_VERSIONS.find((v) => compareMinor(parseMinor(v) as [number, number], target) >= 0) ??
    minSupported;
  return { elixir: chosen, clampedAbove: false };
}

/** Input to {@link designElixirBuild}. */
export interface ElixirBuildInput {
  facts: ProjectFacts;
  signals: ElixirRuntimeSignals;
  builder: ImageBuilder;
  /** The runtime version `chooseBuilder` resolved (`choice.runtime`). */
  runtime: AppBuild["runtime"];
  /** The previous plan's build (`plan.app.build`). */
  recorded?: AppBuild;
  /** The Elixir settings declared in `opscrew/declared.yaml`, if any. */
  declared?: { settings: ElixirSettings; file: string };
  /** The Elixir settings passed via `opscrew design --set build.*`. */
  set?: ElixirSettings;
  /** Optional render check run before writing the plan. */
  render?: (settings: ElixirSettings) => void;
  command: string;
}

/** Result of {@link designElixirBuild}. */
export interface ElixirBuildDesign {
  settings: ElixirSettings;
  lines: string[];
  warnings: string[];
}

/**
 * Resolves `app.build.elixirVersion` and `app.build.otpVersion` for an Elixir / Phoenix app.
 *
 * Precedence for Elixir minor:
 * 1. Explicit `app.build.elixirVersion` (`--set` > `declared.yaml` > `recorded.elixirVersion`)
 * 2. `runtime.version` (from `recorded.runtime.version` when user pinned it, or an exact pin
 *    from `.elixir-version`, `.tool-versions`, or `mise.toml`)
 * 3. `mix.exs` version treated as a minimum floor clamped to `ELIXIR_VERSIONS` (at least
 *    `RUNTIME_DEFAULTS.elixir`)
 * 4. `RUNTIME_DEFAULTS.elixir` (`"1.18"`)
 *
 * Precedence for Erlang/OTP major:
 * 1. Explicit `app.build.otpVersion` (`--set` > `declared.yaml`)
 * 2. `signals.otp.major` (`.erlang-version`, `.tool-versions`, `mise.toml`) when compatible
 * 3. `recorded.otpVersion` from `opscrew/plan.yaml` when compatible
 * 4. `ELIXIR_DEFAULT_OTP[elixirVersion]`
 */
export function designElixirBuild(input: ElixirBuildInput): ElixirBuildDesign {
  const { signals, builder, recorded, declared, set = {}, command } = input;
  const warnings: string[] = [];
  const lines: string[] = [];

  // Only `--set` and `opscrew/declared.yaml` are explicit overrides; `recorded` from the
  // previous plan is kept only while it satisfies the current `mix.exs` floor and OTP compatibility.
  const explicitElixir = set.elixirVersion ?? declared?.settings.elixirVersion;
  const explicitOtp = set.otpVersion ?? declared?.settings.otpVersion;

  if (builder !== "generated-dockerfile") {
    const ignored = [
      ...(explicitElixir !== undefined || recorded?.elixirVersion !== undefined
        ? ["elixirVersion"]
        : []),
      ...(explicitOtp !== undefined || recorded?.otpVersion !== undefined ? ["otpVersion"] : []),
    ];
    if (ignored.length > 0) {
      warnings.push(
        `Left out ${listText(ignored.map((f) => `app.build.${f}`))} because builder "${builder}" does not use OpsCrew's generated Mix Release Dockerfile.`,
      );
    }
    return { settings: {}, lines, warnings };
  }

  const recordedElixir =
    recorded?.elixirVersion ??
    (recorded?.runtime?.language === "elixir"
      ? /^(\d+\.\d+)/.exec(recorded.runtime.version ?? "")?.[1]
      : undefined);

  let elixirVersion: ElixirMinor;
  if (explicitElixir !== undefined) {
    elixirVersion = explicitElixir;
  } else if (signals.elixir?.from === "mix.exs") {
    const floorParts = parseMinor(signals.elixir.minor ?? signals.elixir.version);
    const recParts = parseMinor(recordedElixir);
    if (
      isElixirMinor(recordedElixir) &&
      (floorParts === undefined ||
        recParts === undefined ||
        compareMinor(recParts, floorParts) >= 0)
    ) {
      elixirVersion = recordedElixir;
    } else {
      const clamped = clampElixirMixFloor(signals.elixir.minor ?? signals.elixir.version);
      elixirVersion = clamped.elixir;
      if (isElixirMinor(recordedElixir) && recordedElixir !== elixirVersion) {
        warnings.push(
          `${signals.elixir.file} requires Elixir ${signals.elixir.version}, newer than Elixir ${recordedElixir} recorded in opscrew/plan.yaml; moving to Elixir ${elixirVersion}.`,
        );
      }
      if (clamped.clampedAbove) {
        warnings.push(
          `${signals.elixir.file} asks for Elixir ${signals.elixir.version}, newer than OpsCrew's newest pinned Mix Release builder (${elixirVersion}). Using Elixir ${elixirVersion}; or build with your own Dockerfile.`,
        );
      }
    }
  } else if (signals.elixir !== undefined) {
    const minor = signals.elixir.minor ?? /^(\d+\.\d+)/.exec(input.runtime.version ?? "")?.[1];
    if (!isElixirMinor(minor)) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${signals.elixir.file} pins Elixir ${signals.elixir.version}, and OpsCrew builds Mix Release images for Elixir ${listText(ELIXIR_VERSIONS)}.`,
        {
          hint: `Run \`${command} --set build.elixirVersion=${RUNTIME_DEFAULTS.elixir}\` (or set app.build.elixirVersion to ${orText(ELIXIR_VERSIONS.map((v) => `"${v}"`))}), or build with your own Dockerfile.`,
        },
      );
    }
    elixirVersion = minor;
  } else {
    const runtimeMinor = recordedElixir ?? /^(\d+\.\d+)/.exec(input.runtime.version ?? "")?.[1];
    if (runtimeMinor !== undefined && !isElixirMinor(runtimeMinor)) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `OpsCrew builds Elixir Mix Release images for Elixir ${listText(ELIXIR_VERSIONS)}, and this app requests Elixir ${runtimeMinor}.`,
        {
          hint: `Set app.build.elixirVersion to ${orText(ELIXIR_VERSIONS.map((v) => `"${v}"`))}, or build with your own Dockerfile.`,
        },
      );
    }
    elixirVersion = isElixirMinor(runtimeMinor) ? runtimeMinor : RUNTIME_DEFAULTS.elixir;
  }

  const compatibleOtp = ELIXIR_OTP_COMPAT[elixirVersion];
  let otpVersion: OtpMajor;
  if (explicitOtp !== undefined) {
    if (!compatibleOtp.includes(explicitOtp)) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Elixir ${elixirVersion} is not compatible with Erlang/OTP ${explicitOtp} (supported OTP versions: ${listText(compatibleOtp)}).`,
        {
          hint: `Run \`${command} --set build.otpVersion=${ELIXIR_DEFAULT_OTP[elixirVersion]}\` or upgrade app.build.elixirVersion.`,
        },
      );
    }
    otpVersion = explicitOtp;
  } else if (signals.otp?.major !== undefined) {
    if (isOtpMajor(signals.otp.major) && compatibleOtp.includes(signals.otp.major)) {
      otpVersion = signals.otp.major;
    } else {
      otpVersion =
        recorded?.otpVersion !== undefined && compatibleOtp.includes(recorded.otpVersion)
          ? recorded.otpVersion
          : ELIXIR_DEFAULT_OTP[elixirVersion];
      warnings.push(
        `${signals.otp.file} pins Erlang/OTP ${signals.otp.version}, which is not paired with OpsCrew's pinned Elixir ${elixirVersion} builder (supported OTP: ${listText(compatibleOtp)}). Using Erlang/OTP ${otpVersion}.`,
      );
    }
  } else if (recorded?.otpVersion !== undefined) {
    if (compatibleOtp.includes(recorded.otpVersion)) {
      otpVersion = recorded.otpVersion;
    } else {
      otpVersion = ELIXIR_DEFAULT_OTP[elixirVersion];
      warnings.push(
        `opscrew/plan.yaml recorded Erlang/OTP ${recorded.otpVersion}, which is not compatible with Elixir ${elixirVersion} (supported OTP: ${listText(compatibleOtp)}); switching to Erlang/OTP ${otpVersion}.`,
      );
    }
  } else {
    otpVersion = ELIXIR_DEFAULT_OTP[elixirVersion];
  }

  const settings: ElixirSettings = { elixirVersion, otpVersion };
  input.render?.(settings);

  const serverLabel =
    signals.httpServer === "bandit"
      ? "Bandit"
      : signals.httpServer === "plug_cowboy"
        ? "Plug.Cowboy"
        : undefined;
  const details = [
    ...(signals.phoenix ? ["Phoenix"] : []),
    ...(signals.liveView ? ["LiveView"] : []),
    ...(serverLabel !== undefined ? [serverLabel] : []),
    ...(signals.oban ? ["Oban (in-BEAM on Postgres)"] : []),
  ];
  lines.push(
    `Elixir Mix Release: Elixir ${elixirVersion} / Erlang/OTP ${otpVersion}${details.length > 0 ? ` (${details.join(", ")})` : ""}; RELEASE_DISTRIBUTION=none, releases/COOKIE stripped at build time, read-only rootfs with RELEASE_TMP=/tmp/elixir.`,
  );
  if (signals.oban) {
    lines.push(
      "Oban runs background jobs inside the BEAM supervision tree on PostgreSQL, so no separate queue broker container is added.",
    );
  }

  return { settings, lines, warnings };
}

/** Elixir config and release files checked by {@link checkElixirApp}. */
const ELIXIR_CHECK_FILES = [
  "config/config.exs",
  "config/prod.exs",
  "config/runtime.exs",
  "config/prod.secret.exs",
  "config/releases.exs",
  "rel/vm.args",
  "rel/vm.args.eex",
  "rel/env.sh",
  "rel/env.sh.eex",
] as const;

/** Result of {@link checkElixirApp}. */
export interface ElixirCheckResult {
  /** High-severity findings that block writing the plan. */
  refused: string[];
  /** Medium-severity warnings shown to the user. */
  warnings: string[];
}

/**
 * Runs static Elixir / BEAM SecOps checks (`checkElixirRuntimeConfig`) against the app's
 * repository config files (`config/prod.exs`, `config/runtime.exs`, `rel/vm.args*`, `rel/env.sh*`,
 * and the user's own Dockerfile when `builder: "own-dockerfile"`).
 */
export async function checkElixirApp(
  root: string,
  facts: ProjectFacts,
  plan: DeployPlan,
  signals: ElixirRuntimeSignals,
): Promise<ElixirCheckResult> {
  const dir = appDirOf(facts);
  const files: ElixirRuntimeFile[] = [];
  const seen = new Set<string>();
  const addIfExists = async (repoPath: string, kind?: "dockerfile") => {
    if (seen.has(repoPath)) return false;
    const content = await readTextIfExists(join(root, ...repoPath.split("/")));
    if (content === undefined) return false;
    seen.add(repoPath);
    files.push({ path: repoPath, content, ...(kind === undefined ? {} : { kind }) });
    return true;
  };
  for (const rel of ELIXIR_CHECK_FILES) {
    const foundInApp = await addIfExists(under(dir, rel));
    // Monorepo / umbrella sub-apps often share root `config/` or `rel/` files.
    if (!foundInApp && dir !== ".") {
      await addIfExists(rel);
    }
  }
  if (plan.app.build?.builder === "own-dockerfile") {
    await addIfExists(plan.app.dockerfile, "dockerfile");
  }
  if (files.length === 0) return { refused: [], warnings: [] };

  const findings = checkElixirRuntimeConfig({
    phoenix: signals.phoenix || facts.frameworks.some((f) => f.name === "phoenix"),
    https: plan.dns.domain !== undefined || plan.target.provider !== "localhost",
    files,
  });

  const format = (f: (typeof findings)[number]) => {
    const where =
      f.file === undefined ? "" : f.line === undefined ? ` (${f.file})` : ` (${f.file}:${f.line})`;
    return `${f.title}${where}: ${f.remediation}`;
  };

  return {
    refused: findings.filter((f) => f.severity === "high" || f.severity === "critical").map(format),
    warnings: findings.filter((f) => f.severity === "medium").map(format),
  };
}
