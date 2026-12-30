import { describe, expect, it } from "vitest";
import { testPlan, testServices } from "../__fixtures__/plans";
import {
  buildMeshAclPolicy,
  defaultMeshOperatorTag,
  defaultMeshServerTag,
  HEADSCALE_ADMIN_GROUP,
  HEADSCALE_IMAGE,
  HEADSCALE_PINNED_VERSION,
  mergeMeshAclPolicy,
  removeMeshAclPolicy,
  renderHeadscaleCompose,
  renderHeadscaleConfig,
  renderMeshAclPolicy,
  renderMeshJoinGuidance,
  stripHujson,
  TAILSCALE_PERSONAL_NOTICE,
} from "./index";

describe("Tailscale and Headscale mesh renderers (Feature 056)", () => {
  it("renders a least-privilege Tailscale ACL policy with tagOwners, inter-server ports, and operator SSH/dashboards", () => {
    const base = testPlan({ domain: "example.com", portainer: {} });
    const plan = {
      ...base,
      app: { ...base.app, name: "shop" },
      services: testServices({ postgres: true, redis: true }),
      network: {
        range: "10.200.4.0/24",
        members: [],
        devices: [],
        grants: [{ device: "laptop", service: "db", access: "read-only" as const }],
        publicSsh: true,
        mesh: {
          provider: "tailscale" as const,
          tags: [defaultMeshServerTag("shop")],
          operatorTag: defaultMeshOperatorTag("shop"),
          acceptDns: false,
          nodes: [],
        },
      },
    };

    const raw = renderMeshAclPolicy(plan, { sshPort: 2222 });
    const parsed = JSON.parse(raw) as {
      tagOwners: Record<string, string[]>;
      acls: Array<{ action: string; src: string[]; dst: string[] }>;
    };

    expect(parsed.tagOwners).toEqual({
      "tag:opscrew-shop": ["autogroup:admin"],
      "tag:opscrew-shop-operator": ["autogroup:admin"],
    });
    expect(parsed.acls).toEqual([
      {
        action: "accept",
        src: ["tag:opscrew-shop"],
        dst: ["tag:opscrew-shop:5432", "tag:opscrew-shop:6379"],
      },
      {
        action: "accept",
        src: ["tag:opscrew-shop-operator"],
        // SSH (2222), granted Postgres (5432), Portainer (9443) — NOT ungranted Valkey (6379).
        dst: ["tag:opscrew-shop:2222", "tag:opscrew-shop:5432", "tag:opscrew-shop:9443"],
      },
    ]);
  });

  it("renders Headscale ACL policy with explicit groups and NEVER emits autogroup:admin", () => {
    const base = testPlan({ domain: "example.com", portainer: {} });
    const plan = {
      ...base,
      app: { ...base.app, name: "shop" },
      services: testServices({ postgres: true }),
      network: {
        members: [],
        devices: [],
        grants: [],
        publicSsh: true,
        mesh: {
          provider: "headscale" as const,
          controlUrl: "https://hs.example.com",
          tags: [defaultMeshServerTag("shop")],
          acceptDns: false,
          nodes: [{ name: "app", address: "100.64.0.10" }],
        },
      },
    };

    const raw = renderMeshAclPolicy(plan, {
      sshPort: 22,
      headscaleAdminUsers: ["alice@", "bob@"],
    });
    expect(raw).not.toContain("autogroup:admin");

    const parsed = JSON.parse(raw) as {
      groups: Record<string, string[]>;
      tagOwners: Record<string, string[]>;
      acls: Array<{ action: string; src: string[]; dst: string[] }>;
    };
    expect(parsed.groups).toEqual({ [HEADSCALE_ADMIN_GROUP]: ["alice@", "bob@"] });
    expect(parsed.tagOwners).toEqual({ "tag:opscrew-shop": [HEADSCALE_ADMIN_GROUP] });
    expect(parsed.acls).toEqual([
      {
        action: "accept",
        src: ["tag:opscrew-shop"],
        dst: ["tag:opscrew-shop:5432"],
      },
      {
        action: "accept",
        src: [HEADSCALE_ADMIN_GROUP],
        dst: ["tag:opscrew-shop:22", "tag:opscrew-shop:9443"],
      },
    ]);
  });

  it("merges OpsCrew's tagged ACL section into existing HuJSON while preserving user rules, hosts, and grants", () => {
    const existingHujson = `{
      // Existing tailnet policy with comments and trailing commas
      "hosts": {
        "office-nas": "100.64.0.50",
      },
      "tagOwners": {
        "tag:ci": ["autogroup:admin"],
      },
      /* User-managed ACLs must stay intact */
      "acls": [
        { "action": "accept", "src": ["group:eng"], "dst": ["office-nas:*"] },
      ],
      "ssh": [
        { "action": "check", "src": ["autogroup:member"], "dst": ["autogroup:self"], "users": ["autogroup:nonroot"] },
      ],
    }`;

    expect(() => JSON.parse(stripHujson(existingHujson))).not.toThrow();

    const base = testPlan({ domain: "example.com" });
    const plan = {
      ...base,
      app: { ...base.app, name: "shop" },
      services: testServices({ postgres: true }),
      network: {
        members: [],
        devices: [],
        grants: [],
        publicSsh: true,
        mesh: {
          provider: "tailscale" as const,
          tags: ["tag:opscrew-shop"],
          operatorTag: "tag:opscrew-shop-operator",
          acceptDns: false,
          nodes: [],
        },
      },
    };
    const desired = buildMeshAclPolicy(plan, { sshPort: 22 });
    const merged = mergeMeshAclPolicy(existingHujson, desired, {
      serverTags: ["tag:opscrew-shop"],
      operatorSources: ["tag:opscrew-shop-operator", "autogroup:admin"],
    });

    expect(merged.changed).toBe(true);
    expect(merged.hadComments).toBe(true);
    expect(merged.wasEmpty).toBe(false);
    // Diff formats both sides identically so unchanged user sections stay untouched, while
    // `hadComments` flags removed HuJSON comments separately.
    expect(merged.diffLines.some((l) => l.startsWith("- ") && l.includes("office-nas"))).toBe(
      false,
    );
    expect(merged.diffLines.some((l) => l.startsWith("+ ") && l.includes("tag:opscrew-shop"))).toBe(
      true,
    );
    const out = JSON.parse(merged.afterJson) as {
      hosts: Record<string, string>;
      tagOwners: Record<string, string[]>;
      acls: Array<{ action: string; src: string[]; dst: string[] }>;
      ssh: unknown[];
    };
    // Preserved user sections:
    expect(out.hosts).toEqual({ "office-nas": "100.64.0.50" });
    expect(out.tagOwners["tag:ci"]).toEqual(["autogroup:admin"]);
    expect(out.acls[0]).toEqual({
      action: "accept",
      src: ["group:eng"],
      dst: ["office-nas:*"],
    });
    expect(out.ssh).toHaveLength(1);
    // Added OpsCrew section:
    expect(out.tagOwners["tag:opscrew-shop"]).toEqual(["autogroup:admin"]);
    expect(out.tagOwners["tag:opscrew-shop-operator"]).toEqual(["autogroup:admin"]);
    expect(out.acls).toHaveLength(3);

    // Re-merging is idempotent (changed === false)
    const second = mergeMeshAclPolicy(merged.afterJson, desired, {
      serverTags: ["tag:opscrew-shop"],
      operatorSources: ["tag:opscrew-shop-operator", "autogroup:admin"],
    });
    expect(second.changed).toBe(false);
    expect(second.diffLines).toEqual([]);

    // Removing OpsCrew's section restores only user rules and tags
    const removed = removeMeshAclPolicy(merged.afterJson, desired);
    expect(removed.changed).toBe(true);
    const afterRemove = JSON.parse(removed.afterJson) as typeof out;
    expect(afterRemove.hosts).toEqual({ "office-nas": "100.64.0.50" });
    expect(afterRemove.tagOwners).toEqual({ "tag:ci": ["autogroup:admin"] });
    expect(afterRemove.acls).toEqual([
      { action: "accept", src: ["group:eng"], dst: ["office-nas:*"] },
    ]);
  });

  it("refuses conflicting user tagOwners or ACL rules instead of silently overwriting/deleting them, and preserves legacy ACLs/TagOwners casing", () => {
    const base = testPlan({ domain: "example.com" });
    const plan = {
      ...base,
      app: { ...base.app, name: "shop" },
      services: testServices({ postgres: true }),
      network: {
        members: [],
        devices: [],
        grants: [],
        publicSsh: true,
        mesh: {
          provider: "tailscale" as const,
          tags: ["tag:opscrew-shop"],
          operatorTag: "tag:opscrew-shop-operator",
          acceptDns: false,
          nodes: [],
        },
      },
    };
    const desired = buildMeshAclPolicy(plan, { sshPort: 22 });

    // Conflicting tagOwner -> refused naming the tag
    const conflictingOwner = JSON.stringify({
      tagOwners: { "tag:opscrew-shop": ["group:secops"] },
      acls: [],
    });
    expect(() =>
      mergeMeshAclPolicy(conflictingOwner, desired, { serverTags: ["tag:opscrew-shop"] }),
    ).toThrow(/tag:opscrew-shop/);

    // Conflicting user ACL rule targeting OpsCrew tag -> refused naming the rule
    const conflictingRule = JSON.stringify({
      acls: [{ action: "accept", src: ["group:dev"], dst: ["tag:opscrew-shop:5432"] }],
    });
    expect(() =>
      mergeMeshAclPolicy(conflictingRule, desired, { serverTags: ["tag:opscrew-shop"] }),
    ).toThrow(/group:dev/);

    // Legacy "ACLs" and "TagOwners" casing -> keeps single keys, no duplicate lower-case keys
    const legacyPolicy = JSON.stringify({
      TagOwners: { "tag:ci": ["autogroup:admin"] },
      ACLs: [{ action: "accept", src: ["group:eng"], dst: ["office-nas:*"] }],
    });
    const mergedLegacy = mergeMeshAclPolicy(legacyPolicy, desired, {
      serverTags: ["tag:opscrew-shop"],
    });
    const parsedLegacy = JSON.parse(mergedLegacy.afterJson) as Record<string, unknown>;
    expect("TagOwners" in parsedLegacy).toBe(true);
    expect("tagOwners" in parsedLegacy).toBe(false);
    expect("ACLs" in parsedLegacy).toBe(true);
    expect("acls" in parsedLegacy).toBe(false);

    // Empty policy sets wasEmpty: true (used for Headscale allow-all warning)
    const fromEmpty = mergeMeshAclPolicy("", desired, { serverTags: ["tag:opscrew-shop"] });
    expect(fromEmpty.wasEmpty).toBe(true);
  });

  it("updates and removes OpsCrew's own previously written rules when ports change, while still refusing user conflicts", () => {
    const base = testPlan({ domain: "example.com" });
    const initialPlan = {
      ...base,
      app: { ...base.app, name: "shop" },
      services: testServices({ postgres: true }),
      network: {
        members: [],
        devices: [],
        grants: [],
        publicSsh: true,
        mesh: {
          provider: "tailscale" as const,
          tags: ["tag:opscrew-shop"],
          operatorTag: "tag:opscrew-shop-operator",
          acceptDns: false,
          nodes: [],
        },
      },
    };
    const initialDesired = buildMeshAclPolicy(initialPlan, { sshPort: 22 });
    const existingPolicy = JSON.stringify({
      tagOwners: { "tag:ci": ["autogroup:admin"] },
      acls: [{ action: "accept", src: ["group:eng"], dst: ["office-nas:*"] }],
    });
    const firstMerge = mergeMeshAclPolicy(existingPolicy, initialDesired, {
      serverTags: ["tag:opscrew-shop"],
    });

    // Enable Portainer and add Redis -> both server and operator ports change!
    const updatedPlan = {
      ...initialPlan,
      portainer: { enabled: true, version: "2.33.1", access: "local" as const },
      services: testServices({ postgres: true, redis: true }),
    };
    const updatedDesired = buildMeshAclPolicy(updatedPlan, { sshPort: 22 });

    // With `previous: initialDesired`, OpsCrew recognizes and replaces its own prior rules cleanly
    const secondMerge = mergeMeshAclPolicy(firstMerge.afterJson, updatedDesired, {
      serverTags: ["tag:opscrew-shop"],
      previous: initialDesired,
    });
    expect(secondMerge.changed).toBe(true);
    const afterUpdate = JSON.parse(secondMerge.afterJson) as {
      acls: Array<{ action: string; src: string[]; dst: string[] }>;
    };
    expect(afterUpdate.acls).toEqual([
      { action: "accept", src: ["group:eng"], dst: ["office-nas:*"] },
      {
        action: "accept",
        src: ["tag:opscrew-shop"],
        dst: ["tag:opscrew-shop:5432", "tag:opscrew-shop:6379"],
      },
      {
        action: "accept",
        src: ["tag:opscrew-shop-operator"],
        dst: ["tag:opscrew-shop:22", "tag:opscrew-shop:9443"],
      },
    ]);

    // A user-written rule targeting OpsCrew's tag is STILL refused even when `previous` is passed
    const withUserConflict = JSON.stringify({
      ...JSON.parse(secondMerge.afterJson),
      acls: [
        ...afterUpdate.acls,
        { action: "accept", src: ["group:auditors"], dst: ["tag:opscrew-shop:5432"] },
      ],
    });
    expect(() =>
      mergeMeshAclPolicy(withUserConflict, updatedDesired, {
        serverTags: ["tag:opscrew-shop"],
        previous: updatedDesired,
      }),
    ).toThrow(/group:auditors/);

    // Removing after a port change (current desired differs from what's live) cleans up `previous`!
    const removed = removeMeshAclPolicy(secondMerge.afterJson, initialDesired, {
      previous: updatedDesired,
    });
    expect(removed.changed).toBe(true);
    const afterRemove = JSON.parse(removed.afterJson) as {
      tagOwners: Record<string, string[]>;
      acls: Array<{ action: string; src: string[]; dst: string[] }>;
    };
    expect(afterRemove.tagOwners).toEqual({ "tag:ci": ["autogroup:admin"] });
    expect(afterRemove.acls).toEqual([
      { action: "accept", src: ["group:eng"], dst: ["office-nas:*"] },
    ]);
  });

  it("renders pinned Headscale v0.29.9 config and hardened compose with zero secrets", () => {
    expect(HEADSCALE_PINNED_VERSION).toBe("v0.29.9");
    const config = renderHeadscaleConfig({
      serverUrl: "https://hs.example.com/",
      baseDomain: "tail.example.internal",
    });
    expect(config).toContain("server_url: https://hs.example.com");
    expect(config).toContain("mode: file");
    expect(config).toContain("path: /etc/headscale/policy.hujson");
    expect(config).toContain("base_domain: tail.example.internal");

    const compose = renderHeadscaleCompose();
    expect(compose).toContain(`image: ${HEADSCALE_IMAGE}`);
    expect(compose).toContain("v0.29.9");
    expect(compose).toContain("read_only: true");
    expect(compose).toContain("- ALL");
    expect(compose).toContain("127.0.0.1:8080:8080");
  });

  it("surfaces Tailscale Personal notice, reusable non-ephemeral key advice, and Headscale custom-server steps", () => {
    const tsGuidance = renderMeshJoinGuidance({
      provider: "tailscale",
      tags: ["tag:opscrew-shop"],
      acceptDns: false,
      nodes: [],
    });
    expect(tsGuidance).toContain(TAILSCALE_PERSONAL_NOTICE);
    expect(tsGuidance).toContain("non-commercial");
    expect(tsGuidance).toContain("reusable, pre-authorised, non-ephemeral");
    expect(tsGuidance).toContain("OPSCREW_MESH_AUTHKEY");
    expect(tsGuidance).toContain("policy_file");

    const hsGuidance = renderMeshJoinGuidance({
      provider: "headscale",
      controlUrl: "https://hs.example.com",
      tags: ["tag:opscrew-shop"],
      acceptDns: false,
      nodes: [],
    });
    expect(hsGuidance).toContain("BSD-3-Clause");
    expect(hsGuidance).toContain("v0.29.9");
    expect(hsGuidance).toContain("https://hs.example.com");
    expect(hsGuidance).toContain("--reusable");
    expect(hsGuidance).toContain("Android & iOS");
  });
});
