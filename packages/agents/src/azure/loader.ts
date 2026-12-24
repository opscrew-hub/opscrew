/**
 * Dynamic loader for the separately-installed `@opscrew/provider-azure` managed-cloud plugin
 * (Feature 038, ADR 0040). Core never bundles `@opscrew/provider-azure` directly.
 */
import type { ManagedCloudConnector, ManagedCloudProviderDefinition } from "@opscrew/contracts";
import { loadManagedProviderPlugin, OpsCrewError } from "@opscrew/core";
import { type AzureTarget, AzureTargetSchema, type DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";

export interface LoadedAzurePlugin extends ManagedCloudProviderDefinition {
  readonly designTarget: NonNullable<ManagedCloudProviderDefinition["designTarget"]>;
  readonly applyOverrides: NonNullable<ManagedCloudProviderDefinition["applyOverrides"]>;
  readonly renderHcl: NonNullable<ManagedCloudProviderDefinition["renderHcl"]>;
  readonly renderWorkflow: NonNullable<ManagedCloudProviderDefinition["renderWorkflow"]>;
  readonly madeWith: NonNullable<ManagedCloudProviderDefinition["madeWith"]>;
}

export interface AzurePluginOptions {
  /** Pre-loaded plugin override (for deterministic unit tests). */
  readonly plugin?: ManagedCloudProviderDefinition;
  /** Pre-built connector override (for deterministic unit tests). */
  readonly connector?: ManagedCloudConnector;
  /** Explicitly opt in to workspace fallback in monorepo tests (default `false`, fail-closed). */
  readonly allowWorkspaceFallback?: boolean;
}

export async function loadAzurePlugin(
  deps: Pick<PhaseDeps, "paths" | "runner" | "env" | "reporter">,
  options: AzurePluginOptions = {},
): Promise<LoadedAzurePlugin> {
  const loaded =
    options.plugin ??
    (await loadManagedProviderPlugin("azure", {
      homeDir: deps.paths.homeDir,
      runner: deps.runner,
      env: deps.env,
      reporter: deps.reporter,
      allowWorkspaceFallback: options.allowWorkspaceFallback ?? false,
    }));
  if (
    typeof loaded.designTarget !== "function" ||
    typeof loaded.applyOverrides !== "function" ||
    typeof loaded.renderHcl !== "function" ||
    typeof loaded.renderWorkflow !== "function" ||
    typeof loaded.madeWith !== "function"
  ) {
    throw new OpsCrewError(
      "ARTIFACT_INVALID",
      `Installed Azure provider plugin (${loaded.packageName}) is missing required design/render hooks.`,
      { hint: "Reinstall the plugin with `opscrew plugin add azure`." },
    );
  }
  return loaded as LoadedAzurePlugin;
}

export function resolveAzureConnector(
  plugin: ManagedCloudProviderDefinition,
  deps: Pick<PhaseDeps, "fetch" | "env" | "redactor" | "clock"> &
    Partial<Pick<PhaseDeps, "reporter">>,
  options: AzurePluginOptions & {
    readonly envOverrides?: Readonly<Record<string, string | undefined>>;
  } = {},
): ManagedCloudConnector {
  if (options.connector !== undefined) return options.connector;
  return plugin.createConnector({
    fetch: deps.fetch,
    env: options.envOverrides === undefined ? deps.env : { ...deps.env, ...options.envOverrides },
    redactor: deps.redactor,
    now: () => deps.clock.now(),
    warn: (message) => deps.reporter?.warn(deps.redactor.redact(message)),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
}

/**
 * `env` for the infrastructure engine: its Azure providers read a service principal and the
 * subscription only from `ARM_*`, and the user sets `AZURE_*` for OpsCrew. The user's own `ARM_*`
 * stay as they are.
 * @throws OpsCrewError when the two name different subscriptions: the engine would change one, and
 * OpsCrew write the app's values and read its status in the other.
 */
export function azureEngineEnv(env: PhaseDeps["env"]): PhaseDeps["env"] {
  const own = Object.fromEntries(
    ["SUBSCRIPTION_ID", "TENANT_ID", "CLIENT_ID", "CLIENT_SECRET"].flatMap((name) => {
      const value = env[`AZURE_${name}`]?.trim();
      return value ? [[`ARM_${name}`, value]] : [];
    }),
  );
  const theirs = env.ARM_SUBSCRIPTION_ID?.trim();
  const ours = own.ARM_SUBSCRIPTION_ID;
  if (theirs && ours && theirs.toLowerCase() !== ours.toLowerCase()) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "ARM_SUBSCRIPTION_ID and AZURE_SUBSCRIPTION_ID name two different Azure subscriptions, so OpsCrew stopped: it can't tell which one the app belongs in. Nothing was changed.",
      {
        hint: "Take ARM_SUBSCRIPTION_ID out of the environment, or give both the same subscription.",
      },
    );
  }
  // A service principal of the user's own is not mixed with this one.
  const signedIn = ["ARM_CLIENT_ID", "ARM_USE_OIDC", "ARM_USE_MSI"].some((name) => env[name]);
  const { ARM_SUBSCRIPTION_ID, ...signIn } = own;
  return {
    ...(ARM_SUBSCRIPTION_ID === undefined ? {} : { ARM_SUBSCRIPTION_ID }),
    ...(signedIn ? {} : signIn),
    ...env,
  };
}

export function requireAzureTarget(plan: DeployPlan): AzureTarget {
  if (plan.target.provider !== "azure") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This plan targets ${plan.target.provider}, not Azure.`,
      { hint: "Run `opscrew interview` and choose Azure, or install `@opscrew/provider-azure`." },
    );
  }
  return AzureTargetSchema.parse(plan.target);
}
