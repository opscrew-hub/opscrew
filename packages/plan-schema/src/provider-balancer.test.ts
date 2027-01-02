// Feature 126: what a plan may say about a provider's managed load balancer comes from that
// provider's declaration alone. Kamatera has none, so the test gives it a made-up one.
import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { BALANCER_CHECK_PATH, DeployPlanSchema, parseArtifact } from "./index";

vi.mock("@opscrew/contracts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@opscrew/contracts")>();
  return {
    ...actual,
    CLOUD_PROVIDER_DECLARATIONS: actual.CLOUD_PROVIDER_DECLARATIONS.map((declared) =>
      declared.id === "kamatera"
        ? {
            ...declared,
            loadBalancer: {
              defaultSize: "small",
              sizes: ["small"],
              priceKey: "kamatera-lb",
              currency: "USD" as const,
              minHealthIntervalSeconds: 5,
              sourceFiltering: true,
              checkPort: "traffic" as const,
              join: { restart: "stop" as const, interface: "host-plan" as const },
              certificate: "state" as const,
            },
          }
        : declared,
    ),
  };
});

async function plan(edit: Record<string, unknown> = {}) {
  const text = await readFile(new URL("./__fixtures__/plan.yaml", import.meta.url), "utf8");
  const base = parseArtifact("plan", text, "fixture");
  return {
    ...base,
    target: {
      provider: "kamatera",
      mode: "vps-compose",
      location: "EU-FR",
      serverType: "B2-4096",
      backups: false,
      edge: "caddy",
    },
    scaling: { loadBalancer: { kind: "provider" } },
    ...edit,
  };
}

const messages = (candidate: unknown) => {
  const parsed = DeployPlanSchema.safeParse(candidate);
  return parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
};

describe("a provider's managed load balancer, from its declaration alone (126)", () => {
  it("is accepted for a provider that declares one", async () => {
    expect(messages(await plan())).toEqual([]);
  });

  it("needs OpenTofu where the certificate's key is in the state (FR-12612)", async () => {
    for (const engine of ["auto", "tofu"]) {
      expect(messages(await plan({ infra: { engine } }))).toEqual([]);
    }
    expect(messages(await plan({ infra: { engine: "terraform" } }))).toEqual([
      expect.stringMatching(/^infra\.engine: must be "tofu" with a managed load balancer/),
    ]);
    expect(messages(await plan({ infra: { stateEncryption: false } }))).toEqual([
      expect.stringMatching(/^infra\.stateEncryption: must be true with a managed load balancer/),
    ]);
  });

  it("keeps the check's own path from the app where it is on the visitors' port (D2)", async () => {
    const healthPath = async (path: string) => {
      const base = await plan();
      return messages({ ...base, app: { ...(base as { app: object }).app, healthPath: path } });
    };
    expect(await healthPath("/health")).toEqual([]);
    for (const path of [BALANCER_CHECK_PATH, `${BALANCER_CHECK_PATH}/app`]) {
      expect(await healthPath(path)).toEqual([
        expect.stringMatching(/^app\.healthPath: is a path OpsCrew keeps for the load balancer/),
      ]);
    }
    expect(await healthPath("/health?deep=1")).toEqual([
      expect.stringMatching(/^app\.healthPath: can hold only letters/),
    ]);
  });

  it("records the servers in the private network apart from the balancer (FR-12613)", async () => {
    const base = await plan();
    const deployment = (base as { deployment: object }).deployment;
    const recorded = (servers: Record<string, string>) => ({
      ...base,
      scaling: undefined,
      deployment: { ...deployment, privateNetwork: { provider: "kamatera", servers } },
    });
    expect(messages(recorded({ app: "10.126.1.10" }))).toEqual([]);
    expect(messages(recorded({ app: "somewhere" }))).not.toEqual([]);
  });
});
