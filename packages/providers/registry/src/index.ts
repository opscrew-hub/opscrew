/**
 * The built-in cloud server providers (ADR 0029, ADR 0041): the one place OpsCrew reads provider
 * facts from. Every definition in the generated list is validated when this module loads.
 */
import type { CloudProviderDefinition } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import { CLOUD_TARGET_PROVIDER_IDS } from "@opscrew/plan-schema";
import { CLOUD_PROVIDER_DEFINITIONS } from "./generated/definitions";
import { validateCloudProvider } from "./validate";

/**
 * A cloud server provider definition whose `texts.init` includes plain `tokenSteps` without
 * environment variable names (issue #426). Every built-in provider satisfies this contract;
 * external providers implementing `CloudProviderDefinition` may omit `tokenSteps`.
 */
export interface CloudProviderWithTokenSteps extends CloudProviderDefinition {
  texts: CloudProviderDefinition["texts"] & {
    init: CloudProviderDefinition["texts"]["init"] & {
      tokenSteps: string;
    };
  };
}

/** Read-only plain token creation instructions for a cloud provider, safe for non-terminal UIs. */
export interface ProviderTokenSteps {
  readonly providerId: string;
  readonly displayName: string;
  readonly createUrl: string;
  readonly tokenSteps: string;
  readonly envVars: readonly string[];
  readonly mode: CloudProviderDefinition["credentials"]["mode"];
}

/** Minimal provider shape needed to format terminal credential-setup instructions. */
export interface CredentialFixInput {
  readonly credentials: Pick<CloudProviderDefinition["credentials"], "envVars" | "mode">;
  readonly texts: {
    readonly init: {
      readonly fix?: string;
      readonly tokenSteps?: string;
      readonly scopeNote: string;
    };
  };
}

export interface FormatCredentialFixOptions {
  /** When true, appends `texts.init.scopeNote` (which starts with a space when non-empty). */
  readonly includeScopeNote?: boolean;
}

/** The built-in cloud server providers, in the generated list's order (ADR 0041). */
export const CLOUD_PROVIDERS: readonly CloudProviderDefinition[] = CLOUD_PROVIDER_DEFINITIONS.map(
  (definition) => {
    const validated = validateCloudProvider(definition);
    const init = validated.texts.init as CloudProviderWithTokenSteps["texts"]["init"];
    if (typeof init.tokenSteps !== "string" || init.tokenSteps.trim() === "") {
      throw new OpsCrewError(
        "INTERNAL",
        `The built-in cloud provider definition "${validated.id}" is missing texts.init.tokenSteps.`,
        { hint: "This is a bug in OpsCrew; please report it." },
      );
    }
    return validated;
  },
);

/** True when `id` is one of plan-schema's cloud target providers. */
const isCloudTargetId = (id: string) =>
  (CLOUD_TARGET_PROVIDER_IDS as readonly string[]).includes(id);

/**
 * True when the built-in cloud server provider `id` declares its servers set up by host plans
 * (ADR 0029, D15), so a plan names it only in an own target's `created`; false for any other id.
 */
export function setsUpByHostPlan(id: string): boolean {
  return CLOUD_PROVIDERS.some((provider) => provider.id === id) && !isCloudTargetId(id);
}

/**
 * True when the built-in cloud server provider `id` orders its servers in declared locations
 * (priced, with a public address) rather than on the user's own hardware: derived from the
 * definition's declared location coordinates, never from a provider id.
 */
export function ordersInLocation(id: string): boolean {
  const found = CLOUD_PROVIDERS.find((provider) => provider.id === id);
  return found !== undefined && Object.keys(found.regions.coordinates).length > 0;
}

/**
 * The built-in cloud server providers a plan may name as a cloud target, in order: every one but
 * those set up by host plans (ADR 0029, D15), as plan-schema's `CLOUD_TARGET_PROVIDER_IDS` says.
 */
export const CLOUD_TARGET_PROVIDERS: readonly CloudProviderDefinition[] = CLOUD_PROVIDERS.filter(
  (provider) => isCloudTargetId(provider.id),
);

/**
 * Each cloud provider's credential variables and its name, for help texts: the first variable
 * (`HCLOUD_TOKEN for Hetzner Cloud`), or every variable of a set all of which are needed
 * (`A, B, C and D for Contabo`).
 */
export const CLOUD_CREDENTIALS: string = CLOUD_PROVIDERS.map(
  ({ credentials, displayName }) =>
    `${credentials.mode === "all" ? listText(credentials.envVars) : credentials.envVars[0]} for ${displayName}`,
).join(", ");

/**
 * Single composer for terminal credential-setup instructions (issue #426).
 * Uses the provider's explicit terminal `texts.init.fix` when present (preserving exact
 * per-provider wording for multi-variable credentials and existing CLI output), otherwise
 * composes plain `texts.init.tokenSteps` with `credentials.envVars`.
 */
export function formatCredentialFix(
  provider: CredentialFixInput,
  options: FormatCredentialFixOptions = {},
): string {
  const { fix, tokenSteps, scopeNote } = provider.texts.init;
  let base: string;
  if (fix !== undefined && fix.length > 0) {
    base = fix;
  } else if (tokenSteps !== undefined && tokenSteps.length > 0) {
    const { envVars, mode } = provider.credentials;
    const trimmed = tokenSteps.trim();
    if (mode === "all" && envVars.length > 1) {
      const ended = /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
      base = `${ended} Set them as ${listText(envVars)}.`;
    } else {
      const body = trimmed.replace(/\.+$/, "");
      base = `${body} and set it as ${envVars[0]}.`;
    }
  } else {
    base = "";
  }
  return options.includeScopeNote ? `${base}${scopeNote}` : base;
}

/**
 * Read-only list of plain token steps for every built-in cloud server provider, in registry order.
 * Safe for non-terminal UIs; never reads environment variable values.
 */
export function listTokenSteps(): readonly ProviderTokenSteps[] {
  return CLOUD_PROVIDERS.map((provider) => {
    const { id, displayName, credentials, texts } = provider as CloudProviderWithTokenSteps;
    return {
      providerId: id,
      displayName,
      createUrl: credentials.createUrl,
      tokenSteps: texts.init.tokenSteps,
      envVars: [...credentials.envVars],
      mode: credentials.mode,
    };
  });
}

/** The definition of the cloud server provider `id`; throws `INVALID_INPUT` for any other id. */
export function cloudProvider(id: string): CloudProviderDefinition {
  const found = CLOUD_PROVIDERS.find((provider) => provider.id === id);
  if (found !== undefined) return found;
  throw new OpsCrewError("INVALID_INPUT", `OpsCrew does not create servers on "${id}".`, {
    hint: `Choose one of its cloud providers: ${listText(CLOUD_PROVIDERS.map((provider) => provider.id))}.`,
  });
}
