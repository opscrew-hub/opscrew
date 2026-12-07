import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { blockingPolicyFailures, evaluateCompanionPolicies, evaluatePlanPolicies } from "./index";

const DIGEST = `sha256:${"a".repeat(64)}`;

function validPlan(overrides: Record<string, unknown> = {}) {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    app: {
      name: "mail",
      port: 3000,
      healthPath: "/health",
      dockerfile: "Dockerfile",
      memoryMb: 256,
      env: [{ name: "RELAY_PASSWORD", secret: true, source: "user", optional: false }],
    },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "fsn1",
      serverType: "cx23",
      backups: true,
      edge: "caddy",
    },
    dns: { provider: "cloudflare", domain: "mail.example.com", www: false, proxied: false },
    deploy: { strategy: "recreate", drainSeconds: 10 },
    services: [],
    externalServices: [],
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: {
      sshAllowedCidrs: ["198.51.100.10/32"],
      httpAllowedFrom: "any",
    },
    cost: {
      monthly: { amount: 0, currency: "EUR" },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-01-01T00:00:00Z",
    },
    codeChanges: [],
    infra: { engine: "tofu", dir: "opscrew/infra" },
    deployment: {},
    ...overrides,
  });
}

function validCompanion(overrides: Record<string, unknown> = {}) {
  return {
    name: "postfix",
    image: { repository: "mailcow/postfix", tag: "1.76", digest: DIGEST },
    memoryMb: 256,
    env: { MYHOSTNAME: "mail.example.com" },
    envFrom: ["RELAY_PASSWORD"],
    volumes: [{ volume: "vmail", target: "/var/vmail", readOnly: false }],
    publicPorts: [{ port: 25, protocol: "tcp", purpose: "SMTP" }],
    capAdd: ["NET_BIND_SERVICE"],
    ...overrides,
  };
}

describe("evaluateCompanionPolicies (Feature 070 Wave 2)", () => {
  it("returns empty results when companions are absent or all disabled", () => {
    expect(evaluateCompanionPolicies(validPlan())).toEqual([]);
    const disabled = validPlan({
      companions: [
        {
          name: "ml",
          image: { repository: "ghcr.io/immich-app/ml", tag: "v1", digest: DIGEST },
          memoryMb: 256,
          enabled: false,
        },
      ],
    });
    expect(evaluateCompanionPolicies(disabled)).toEqual([]);
  });

  it("passes all companion policies on a hardened digest-pinned plan", () => {
    const plan = validPlan({
      storage: { volumes: [{ name: "vmail", dir: "vmail" }] },
      companions: [validCompanion()],
    });
    const results = evaluateCompanionPolicies(plan);
    expect(results.map((r) => r.policyId)).toEqual([
      "companions-digest-pinned",
      "companions-hardened-no-privileged",
      "companions-no-docker-socket-or-system-mounts",
      "companions-env-non-secret",
      "companions-public-ports-declared-and-recreate",
    ]);
    expect(blockingPolicyFailures(results)).toEqual([]);
  });

  it("blocks unpinned images, privileged/host flags, disallowed caps, docker.sock mounts, secret env, and unsafe public ports even if schema validation is bypassed", () => {
    const rawBadPlan = {
      ...validPlan(),
      deploy: { strategy: "rolling", drainSeconds: 10 },
      companions: [
        {
          name: "bad",
          enabled: true,
          image: { repository: "mailcow/postfix", tag: "latest", digest: "not-a-digest" },
          memoryMb: 256,
          privileged: true,
          network_mode: "host",
          pid: "host",
          capAdd: ["SYS_ADMIN"],
          volumes: [
            { volume: "sock", source: "/var/run/docker.sock", target: "/var/run/docker.sock" },
          ],
          tmpfs: ["/etc"],
          env: { API_SECRET: "nope", OPSCREW_FOO: "bar" },
          envFrom: ["UNDECLARED_VAR"],
          publicPorts: [{ port: 22, protocol: "tcp" }],
        },
      ],
    } as unknown as ReturnType<typeof validPlan>;

    const results = evaluateCompanionPolicies(rawBadPlan);
    const failedIds = blockingPolicyFailures(results).map((r) => r.policyId);
    expect(failedIds).toEqual([
      "companions-digest-pinned",
      "companions-hardened-no-privileged",
      "companions-no-docker-socket-or-system-mounts",
      "companions-env-non-secret",
      "companions-public-ports-declared-and-recreate",
    ]);
  });

  it("allows companion-declared publicPorts in evaluatePlanPolicies while blocking undeclared firewall ports", () => {
    const plan = validPlan({
      storage: { volumes: [{ name: "vmail", dir: "vmail" }] },
      companions: [validCompanion()],
    });
    const planJsonWithRules = (extraRules: object[]) => ({
      planned_values: {
        root_module: {
          child_modules: [
            {
              resources: [
                {
                  address: "module.server.hcloud_server.this",
                  type: "hcloud_server",
                  name: "this",
                  values: {
                    ssh_keys: ["123"],
                    delete_protection: true,
                    backups: true,
                    firewall_ids: [1],
                  },
                },
                {
                  address: "module.server.hcloud_firewall.this",
                  type: "hcloud_firewall",
                  name: "this",
                  values: {
                    id: 1,
                    apply_to: [{ label_selector: "app=mail" }],
                    rule: [
                      {
                        direction: "in",
                        protocol: "tcp",
                        port: "22",
                        source_ips: ["198.51.100.10/32"],
                      },
                      {
                        direction: "in",
                        protocol: "tcp",
                        port: "80",
                        source_ips: ["0.0.0.0/0", "::/0"],
                      },
                      {
                        direction: "in",
                        protocol: "tcp",
                        port: "443",
                        source_ips: ["0.0.0.0/0", "::/0"],
                      },
                      {
                        direction: "in",
                        protocol: "udp",
                        port: "443",
                        source_ips: ["0.0.0.0/0", "::/0"],
                      },
                      {
                        direction: "in",
                        protocol: "tcp",
                        port: "25",
                        source_ips: ["0.0.0.0/0", "::/0"],
                      },
                      ...extraRules,
                    ],
                  },
                },
              ],
            },
          ],
        },
      },
    });

    const okResults = evaluatePlanPolicies(planJsonWithRules([]), plan);
    const noAdminOk = okResults.find((r) => r.policyId === "no-open-admin-ports");
    expect(noAdminOk?.passed).toBe(true);
    expect(noAdminOk?.message).toContain("tcp/25");

    const badResults = evaluatePlanPolicies(
      planJsonWithRules([
        {
          direction: "in",
          protocol: "tcp",
          port: "5432",
          source_ips: ["0.0.0.0/0"],
        },
      ]),
      plan,
    );
    const noAdminBad = badResults.find((r) => r.policyId === "no-open-admin-ports");
    expect(noAdminBad?.passed).toBe(false);
    expect(noAdminBad?.message).toContain("tcp/5432");
  });
});

describe("the app's own capAdd in the companions' capability policy (#259)", () => {
  const POLICY = "companions-hardened-no-privileged";

  it("checks app.capAdd against the same allowlist, with or without companions", () => {
    const appOnly = validPlan({
      app: { ...validPlan().app, capAdd: ["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER"] },
    });
    const results = evaluateCompanionPolicies(appOnly);
    expect(results.map((r) => r.policyId)).toEqual([POLICY]);
    expect(results[0]).toMatchObject({ passed: true, resource: "app" });
    expect(results[0]?.title).toMatch(/^The app runs hardened/);

    // Bypassing the schema, a capability outside the allowlist is blocked.
    const raw = { ...appOnly, app: { ...appOnly.app, capAdd: ["CHOWN", "SYS_ADMIN"] } };
    const blocked = blockingPolicyFailures(evaluateCompanionPolicies(raw as never));
    expect(blocked.map((r) => r.policyId)).toEqual([POLICY]);
    expect(blocked[0]?.message).toContain('app: disallowed capability "SYS_ADMIN"');

    // Beside companions, one policy covers both.
    const both = {
      ...validPlan({
        storage: { volumes: [{ name: "vmail", dir: "vmail" }] },
        companions: [validCompanion()],
      }),
      app: { ...appOnly.app, capAdd: ["NET_ADMIN"] },
    };
    const failures = blockingPolicyFailures(evaluateCompanionPolicies(both as never));
    expect(failures.map((r) => r.policyId)).toEqual([POLICY]);
    expect(failures[0]?.title).toMatch(/^The app and companions run hardened/);
    expect(failures[0]?.message).toContain('app: disallowed capability "NET_ADMIN"');
  });

  it("emits nothing new for a plan without app.capAdd", () => {
    expect(evaluateCompanionPolicies(validPlan())).toEqual([]);
    const plan = validPlan({
      storage: { volumes: [{ name: "vmail", dir: "vmail" }] },
      companions: [validCompanion()],
    });
    const policy = evaluateCompanionPolicies(plan).find((r) => r.policyId === POLICY);
    expect(policy).toEqual({
      policyId: POLICY,
      title:
        "Companions run hardened without privileged mode, host namespaces, or unsafe capabilities",
      severity: "critical",
      passed: true,
      message:
        "All enabled companions drop all capabilities, stay on the isolated app network, and request only allowlisted capabilities.",
      resource: "companions",
    });
  });
});
