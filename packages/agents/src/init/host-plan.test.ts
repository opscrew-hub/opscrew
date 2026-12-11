// `opscrew init` with only the credentials of a provider whose servers are set up by host plans
// (ADR 0029, D15): it is no cloud target, yet init still picks it by its credentials and checks
// them, here through a fake connector.
import { CLOUD_PROVIDER_DECLARATIONS, type VpsConnector } from "@opscrew/contracts";
import { fakeToken } from "@opscrew/core/testing";
import { CLOUD_TARGET_PROVIDER_IDS, hostPlanProviderIds } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { describe, expect, it, vi } from "vitest";
import { createTestPhaseDeps } from "../testing";
import { runInitChecks } from "./index";

const { verified } = vi.hoisted(() => ({ verified: [] as string[] }));

vi.mock("@opscrew/providers", async (importActual) => {
  const actual = await importActual<typeof import("@opscrew/providers")>();
  const { hostPlanProviderIds: hostPlanIds } = await import("@opscrew/plan-schema");
  const hostPlan = hostPlanIds();
  const CLOUD_PROVIDERS = actual.CLOUD_PROVIDERS.map((definition) =>
    hostPlan.has(definition.id)
      ? {
          ...definition,
          connector: (deps: { env: Record<string, string | undefined> }): VpsConnector => ({
            id: definition.id as VpsConnector["id"],
            displayName: definition.displayName,
            credentials: {
              envVars: [...definition.credentials.envVars],
              description: "",
              scopes: [],
              createUrl: "",
            },
            configured: true,
            servers: undefined,
            catalog: () => {
              throw new Error("no catalogue in this test");
            },
            async verifyCredentials() {
              verified.push(definition.credentials.envVars.map((name) => deps.env[name]).join(","));
              return { ok: true, message: "The API token works." };
            },
          }),
        }
      : definition,
  );
  return {
    ...actual,
    CLOUD_PROVIDERS,
    cloudProvider: (id: string) =>
      CLOUD_PROVIDERS.find((p) => p.id === id) ?? actual.cloudProvider(id),
  };
});

/**
 * The first host-plan provider whose credentials have a token sample, so `init` can recognise them
 * (netcup's refresh token has none: it comes from a device login, not a pasted token).
 */
const HOST_PLAN =
  [...hostPlanProviderIds()].find(
    (id) =>
      (CLOUD_PROVIDER_DECLARATIONS.find((declaration) => declaration.id === id)?.credentials
        .redaction.length ?? 0) > 0,
  ) ?? "";

/** Every credential of the host-plan provider, each a fake from its declared token sample. */
function hostPlanEnv(): Record<string, string> {
  const declaration = CLOUD_PROVIDER_DECLARATIONS.find(({ id }) => id === HOST_PLAN);
  const sample = declaration?.credentials.redaction[0]?.sample ?? "";
  return Object.fromEntries(
    cloudProvider(HOST_PLAN).credentials.envVars.map((name) => [name, fakeToken(sample, name)]),
  );
}

describe("opscrew init with only a host-plan provider's credentials", () => {
  it("picks that provider by its credentials and checks them", async () => {
    expect(HOST_PLAN).not.toBe("");
    expect(CLOUD_TARGET_PROVIDER_IDS).not.toContain(HOST_PLAN);
    verified.length = 0;
    const env = hostPlanEnv();
    const deps = await createTestPhaseDeps({ env });
    const checks = await runInitChecks(deps, {
      services: { which: () => undefined, nodeVersion: "22.12.0" },
    });
    const check = checks.find(({ id }) => id === "provider");
    const definition = cloudProvider(HOST_PLAN);
    expect(check?.title).toMatch(new RegExp(`^${definition.displayName} (credentials|token)$`));
    expect(check?.status).toBe("pass");
    // Chosen by its credentials (`source: "token"`): no plan or answers chose it.
    expect(check?.message).toContain("No provider is chosen yet.");
    expect(verified).toEqual([definition.credentials.envVars.map((name) => env[name]).join(",")]);
  });
});
