/**
 * Feature 087's Elixir / Phoenix runtime signals as `analyze`, `design`, and `adapt` read them:
 * calls `detectElixirRuntime`, refines plain Plug facts (`appKind` / default port 4000), derives
 * deterministic analysis risks, and builds {@link ElixirBuiltApp} for `renderDockerAssets`.
 */
import { join } from "node:path";
import { exists } from "@opscrew/core";
import { detectElixirRuntime, type ElixirRuntimeSignals } from "@opscrew/detect";
import { ELIXIR_DEFAULT_PORT, type ElixirBuiltApp } from "@opscrew/iac-templates";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { appDirOf, under } from "../design/code-changes";

/** Detection's Elixir runtime signals of the app in `appDir`. */
export function elixirRuntimeSignals(root: string, appDir: string): Promise<ElixirRuntimeSignals> {
  return detectElixirRuntime(root, appDir);
}

/**
 * Refines `facts` for an Elixir Mix project: a plain Plug app (with `bandit` or `plug_cowboy`
 * but without Phoenix) has no framework entry in `FRAMEWORK_SPECS`, so `detectProject` marks it
 * `appKind: "unknown"` with no port. Give it `appKind: "api"` and default port 4000 when unset.
 */
export function withElixirFacts(
  facts: ProjectFacts,
  signals: Pick<ElixirRuntimeSignals, "mixProject" | "httpServer">,
): ProjectFacts {
  if (!signals.mixProject) return facts;
  const appKind =
    facts.appKind === "unknown" && signals.httpServer !== undefined ? "api" : facts.appKind;
  const port =
    facts.port ??
    (signals.httpServer !== undefined || appKind !== "unknown" ? ELIXIR_DEFAULT_PORT : undefined);
  if (appKind === facts.appKind && port === facts.port) return facts;
  return {
    ...facts,
    appKind,
    ...(port === undefined ? {} : { port }),
  };
}

/**
 * Deterministic deployment risks for an Elixir / Phoenix repository (shown in `ARCHITECTURE.md`
 * and `architecture.json`). Never includes secret values.
 */
export function elixirAnalyzeRisks(
  facts: Pick<ProjectFacts, "build">,
  signals: Pick<
    ElixirRuntimeSignals,
    "mixProject" | "hasMixLock" | "ectoSql" | "releaseModule" | "migrationsAtStartup"
  >,
): string[] {
  if (!signals.mixProject) return [];
  const risks: string[] = [];
  if (!signals.hasMixLock) {
    risks.push(
      "The Elixir project has no `mix.lock`, so production builds are not locked to exact Hex package versions. Run `mix deps.get` and commit `mix.lock`.",
    );
  }
  if (
    signals.ectoSql &&
    signals.releaseModule === undefined &&
    !signals.migrationsAtStartup &&
    (facts.build.releaseCommand === undefined || /\bmix\b/.test(facts.build.releaseCommand))
  ) {
    risks.push(
      "Ecto (`ecto_sql`) was detected without a release migration module (`lib/*/release.ex` defining `migrate`). OpsCrew's Mix Release runtime image does not ship `mix`, so run `mix phx.gen.release` to enable automated release migrations before traffic switches.",
    );
  }
  return risks;
}

/** Derives a safe OTP snake_case fallback name if `mix.exs` used a dynamic module attribute for `app:`. */
function fallbackOtpAppName(facts: Pick<ProjectFacts, "name" | "build">): string {
  const fromRelease = facts.build.releaseCommand
    ? /\bbin\/([a-z][a-z0-9_]*)\s+eval\b/.exec(facts.build.releaseCommand)?.[1]
    : undefined;
  if (fromRelease !== undefined) return fromRelease;
  const sanitized = facts.name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+/, "");
  return /^[a-z]/.test(sanitized) ? sanitized : `app_${sanitized || "release"}`;
}

/**
 * Builds {@link ElixirBuiltApp} from `detectElixirRuntime` signals (and checks whether
 * `config/config.exs` exists for early Docker layer caching). Returns `undefined` when the app is
 * not an Elixir Mix project.
 */
export async function elixirBuiltApp(
  root: string,
  facts: Pick<ProjectFacts, "name" | "appDir" | "frameworks" | "services" | "build">,
  known?: ElixirRuntimeSignals,
): Promise<ElixirBuiltApp | undefined> {
  const dir = appDirOf(facts as ProjectFacts);
  const signals = known ?? (await elixirRuntimeSignals(root, dir));
  if (!signals.mixProject) return undefined;
  const hasConfig =
    (await exists(join(root, ...under(dir, "config/config.exs").split("/")))) ||
    (dir !== "." && (await exists(join(root, "config", "config.exs"))));
  const phoenix = signals.phoenix || facts.frameworks.some((f) => f.name === "phoenix");
  return {
    appName: signals.appName ?? fallbackOtpAppName(facts),
    phoenix,
    liveView: signals.liveView,
    ...(signals.httpServer === undefined ? {} : { httpServer: signals.httpServer }),
    ectoSql: signals.ectoSql,
    ...(signals.releaseModule === undefined ? {} : { releaseModule: signals.releaseModule }),
    hasAssetsDeploy: signals.hasAssetsDeploy,
    assetTools: signals.assetTools,
    hasConfig,
  };
}
