import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import {
  keptSwarmAddonVariables,
  type SwarmAddonRecord,
  swarmAddonChange,
  swarmAddonChangeNotes,
  swarmAddonLeftText,
  swarmAddonRecordIn,
  swarmAddonVariableSources,
} from "./addon-owner";
import { renderSwarmAddonStack, type SwarmAddonKind } from "./addons";

const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const OTHER_NODE = "b7g2m9k4p1q8r5t3v6w0y2z4a";

function planOf(app: string, overrides: Record<string, unknown>): DeployPlan {
  const base = portainerTestPlan({ web: { mode: "proxy", port: 8080 } });
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, name: app },
    deploy: { ...base.deploy, snapshots: false },
    target: { ...base.target, swarm: true },
    ...overrides,
  });
}

const grafana = (user: string, version = "1.21.3") => ({
  observability: {
    grafanaCloud: {
      enabled: true,
      version,
      metrics: { url: "https://prom.example.com/api/prom/push", user },
      logs: { url: "https://logs.example.com/loki/api/v1/push", user },
    },
  },
});
const headscaleAt = (version: string) => ({
  headscale: { enabled: true, version, hostname: "mesh.example.com" },
});
const headscale = headscaleAt("0.29.8");
const gitea = (over: Record<string, unknown> = {}) => ({
  gitea: {
    enabled: true,
    version: "28.4.0",
    hostname: "git.example.com",
    adminEmail: "admin@example.com",
    appIntegration: { enabled: false },
    ...over,
  },
});
const beszel = (settings: Record<string, unknown>) => ({
  observability: { beszel: { enabled: true, version: "0.21.1", ...settings } },
});

const render = (
  app: string,
  kind: SwarmAddonKind,
  settings: Record<string, unknown>,
  node = NODE,
) => renderSwarmAddonStack(planOf(app, settings), kind, { dataNodeId: node, configs: "file" });

/** The stack as `rendered` runs: what it says about itself, and its file. */
const running = (rendered: { compose: string }): SwarmAddonRecord & { compose: string } => ({
  ...swarmAddonRecordIn(rendered.compose),
  compose: rendered.compose,
});

const SHOP = "opscrew-shop";
const BLOG = "opscrew-blog";

describe("whose settings an add-on's stack on a Swarm has (113, FR-11318)", () => {
  it("records the project on the stack, with no address or account in the record", () => {
    const rendered = render("shop", "grafana-cloud", grafana("1234567"));
    expect(swarmAddonRecordIn(rendered.compose)).toEqual({
      owner: SHOP,
      settingsSha256: rendered.settingsSha256,
      specSha256: rendered.specSha256,
    });
    // The owner is a record, not a setting: two projects with the same settings render the same.
    const second = render("blog", "grafana-cloud", grafana("1234567"));
    expect(second.specSha256).toBe(rendered.specSha256);
    expect(swarmAddonChange(second, running(rendered), { own: BLOG, users: [SHOP] })).toEqual({
      kind: "same",
    });
    // A version is not a setting, and an account is.
    expect(render("shop", "grafana-cloud", grafana("1234567", "1.22.0")).settingsSha256).toBe(
      rendered.settingsSha256,
    );
    expect(render("shop", "grafana-cloud", grafana("7654321")).settingsSha256).not.toBe(
      rendered.settingsSha256,
    );
  });

  it("knows a stack file someone changed by hand", () => {
    const rendered = render("shop", "grafana-cloud", grafana("1234567"));
    const edited = rendered.compose.replaceAll("prom.example.com", "other.example.com");
    expect(swarmAddonRecordIn(edited).specSha256).not.toBe(rendered.specSha256);
    expect(
      swarmAddonChange(rendered, running({ compose: edited }), { own: SHOP, users: [] }),
    ).toEqual({
      kind: "update",
    });
    expect(swarmAddonRecordIn("not: [a stack")).toEqual({});
  });

  it("leaves another project's account and its network policy alone, and says whose they are", () => {
    for (const [kind, first, second] of [
      ["grafana-cloud", grafana("1234567"), grafana("7654321")],
      // The policy has the app's own tag, so two apps never have the same.
      ["headscale", headscale, headscale],
    ] as const) {
      const change = swarmAddonChange(
        render("blog", kind, second),
        running(render("shop", kind, first)),
        { own: BLOG, users: [SHOP, BLOG] },
      );
      expect(change).toEqual({ kind: "leave", owner: SHOP, why: "settings" });
      const text = swarmAddonLeftText(kind, change as never);
      expect(text).toContain(`has the settings of ${SHOP}, whose project turned it on`);
      expect(text).toContain("turn it off there");
      // Its policy has the app's own tag: no other project can set the same.
      expect(text.includes("the same ones here")).toBe(kind !== "headscale");
    }
  });

  it("lets any project move the versions on, and keeps the owner's settings and values", () => {
    const live = render("shop", "grafana-cloud", grafana("1234567", "1.21.2"));
    const change = swarmAddonChange(
      render("blog", "grafana-cloud", grafana("7654321", "1.21.3")),
      running(live),
      { own: BLOG, users: [SHOP] },
    );
    if (change.kind !== "versions") throw new Error(`It is ${change.kind}.`);
    expect(change.versions).toEqual([expect.stringMatching(/^alloy 1\.21\.2 → 1\.21\.3$/)]);
    expect(change.compose).toContain("1234567");
    expect(change.compose).not.toContain("7654321");
    expect(swarmAddonRecordIn(change.compose)).toEqual({
      owner: SHOP,
      settingsSha256: live.settingsSha256,
      specSha256: change.specSha256,
    });
    expect(keptSwarmAddonVariables(change, live, live.compose)).toEqual(["GRAFANA_API_KEY"]);
    expect(swarmAddonChangeNotes(change, true).join("\n")).toContain(`Set up by ${SHOP}`);
  });

  it("never puts older versions on: not the owner alone, nor a takeover, nor another project", () => {
    const newer = running(render("shop", "gitea", gitea({ version: "28.6.0" })));
    const bigger = { memoryMb: { gitea: 768 } };
    for (const [app, settings, users] of [
      // The owner's app is the only one left, and its plan still has the version it began with.
      ["shop", {}, [SHOP]],
      ["shop", {}, [SHOP, BLOG]],
      ["shop", bigger, [SHOP]],
      // The owner is gone.
      ["blog", bigger, [BLOG]],
      ["blog", bigger, []],
      ["blog", bigger, [SHOP]],
      ["blog", {}, [SHOP]],
    ] as const) {
      const change = swarmAddonChange(render(app, "gitea", gitea(settings)), newer, {
        own: `opscrew-${app}`,
        users,
      });
      const at = `${app} ${JSON.stringify(settings)} ${users.join(" ")}`;
      expect(change, at).toEqual({
        kind: "leave",
        owner: SHOP,
        why: "newer",
        versions: [{ name: "gitea", runs: "28.6.0", wanted: "28.4.0" }],
      });
    }
    // Nor when someone changed the file by hand.
    const edited = {
      ...newer,
      compose: newer.compose.replaceAll("on-failure", "any"),
      specSha256: "0",
    };
    expect(
      swarmAddonChange(render("shop", "gitea", gitea()), edited, { own: SHOP, users: [SHOP] }),
    ).toMatchObject({ kind: "leave", why: "newer" });
  });

  it("says which version runs, and where to set it", () => {
    const left = (kind: SwarmAddonKind, live: object, desired: object) => {
      const change = swarmAddonChange(
        render("blog", kind, desired as never),
        running(render("shop", kind, live as never)),
        { own: BLOG, users: [SHOP] },
      );
      if (change.kind !== "leave") throw new Error(`It is ${change.kind}.`);
      return swarmAddonLeftText(kind, change);
    };
    expect(left("gitea", gitea({ version: "28.6.0" }), gitea())).toBe(
      "opscrew-gitea runs gitea 28.6.0, newer than the 28.4.0 this project has, so it stays as it is. Set `gitea.version` to 28.6.0 in this project's plan, then run `opscrew provision`.",
    );
    expect(left("headscale", headscaleAt("0.29.9"), headscale)).toContain(
      "Set `headscale.version` to 0.29.9 in this project's plan",
    );
    expect(
      left("grafana-cloud", grafana("1234567", "1.22.0"), grafana("1234567", "1.21.3")),
    ).toContain("run `opscrew addon enable grafana-cloud`");
    // Another of its images is OpsCrew's to pin.
    const text = swarmAddonLeftText("gitea", {
      kind: "leave",
      owner: SHOP,
      why: "newer",
      versions: [{ name: "caddy", runs: "2.12.0", wanted: "2.11.4" }],
    });
    expect(text).toContain("Update OpsCrew, then run `opscrew provision`");
    expect(text).not.toContain("gitea.version");
  });

  it("never lets a shared Headscale skip a minor version", () => {
    const live = (version: string) => running(render("shop", "headscale", headscaleAt(version)));
    for (const [app, users] of [
      ["shop", [SHOP]],
      ["blog", [SHOP]],
      ["blog", [BLOG]],
    ] as const) {
      const run = (from: string, to: string) =>
        swarmAddonChange(render(app, "headscale", headscaleAt(to)), live(from), {
          own: `opscrew-${app}`,
          users,
        });
      const skipped = run("0.28.4", "0.30.1");
      expect(skipped, app).toMatchObject({
        kind: "leave",
        why: "step",
        versions: [{ name: "headscale", runs: "0.28.4", wanted: "0.30.1" }],
      });
      expect(swarmAddonLeftText("headscale", skipped as never)).toContain(
        "Set `headscale.version` to a 0.29.x release",
      );
      expect(run("0.28.4", "0.29.9").kind, app).not.toBe("leave");
    }
  });

  it("lets the next user take the stack over once the owner no longer uses it", () => {
    const live = render("shop", "gitea", gitea());
    const desired = render("blog", "gitea", gitea({ memoryMb: { gitea: 768 } }));
    const change = swarmAddonChange(desired, running(live), { own: BLOG, users: [BLOG] });
    expect(change).toEqual({ kind: "take-over", owner: SHOP });
    // Gitea's data was made with the keys it has: only its address is the new project's.
    const kept = keptSwarmAddonVariables(change, desired, live.compose);
    expect(kept).not.toContain("GITEA_ROOT_URL");
    expect(kept.length).toBe(desired.envKeys.length - 1);
    expect(swarmAddonChangeNotes(change, kept.length > 0).join("\n")).toMatch(
      /Set up by opscrew-shop, .*\nIts data stays, with the passwords that opscrew-shop's project has/,
    );
    // Not with its data on another node, nor from a file that isn't what runs.
    expect(
      swarmAddonChange(
        render("blog", "gitea", gitea({ memoryMb: { gitea: 768 } }), OTHER_NODE),
        running(live),
        {
          own: BLOG,
          users: [],
        },
      ),
    ).toEqual({ kind: "leave", owner: SHOP, why: "node" });
    const unread = swarmAddonChange(
      desired,
      { ...running(live), compose: "" },
      { own: BLOG, users: [] },
    );
    expect(unread).toEqual({ kind: "leave", owner: SHOP, why: "unread" });
    // What it says to do can be done without that project, which may be gone. Its volumes have
    // passwords that this project doesn't have.
    for (const why of ["unread", "node"] as const) {
      const text = swarmAddonLeftText("gitea", { kind: "leave", owner: SHOP, why });
      expect(text).toContain("`opscrew addon disable gitea`");
      expect(text).not.toMatch(/in that project|project of/);
      expect(text.includes("delete its volumes")).toBe(why === "unread");
      expect(
        swarmAddonLeftText("grafana-cloud", { kind: "leave", owner: SHOP, why }),
      ).not.toContain("volumes");
    }
  });

  it("knows a setting of Gitea's from the passwords its data was made with", () => {
    const envKeys = ["GITEA_ADMIN_EMAIL", "GITEA_ROOT_URL", "GITEA_SECRET_KEY"];
    expect(keptSwarmAddonVariables({ kind: "update" }, { kind: "gitea", envKeys }, "")).toEqual([
      "GITEA_SECRET_KEY",
    ]);
  });

  it("keeps Beszel's keys only while the hub is OpsCrew's own", () => {
    const hub = render("shop", "beszel", beszel({ mode: "hub" }));
    const kept = keptSwarmAddonVariables({ kind: "update" }, hub, hub.compose);
    expect(kept).toEqual(hub.envKeys);
    const agent = render(
      "shop",
      "beszel",
      beszel({
        mode: "agent",
        hubUrl: "https://hub.example.com",
        hubKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5${"A".repeat(48)}`,
      }),
    );
    expect(keptSwarmAddonVariables({ kind: "update" }, agent, hub.compose)).toEqual([]);
    expect(keptSwarmAddonVariables({ kind: "update" }, hub, agent.compose)).toEqual([]);
    // A file that can't be read says nothing of them: they are looked for, and not found.
    expect(keptSwarmAddonVariables({ kind: "update" }, hub, undefined)).toEqual(hub.envKeys);
  });

  it("knows which service holds each variable", () => {
    const { compose, envKeys, secrets } = render("shop", "gitea", gitea());
    const sources = swarmAddonVariableSources(compose);
    expect(sources.get("GITEA_ROOT_URL")).toEqual({
      service: "gitea",
      name: "GITEA__server__ROOT_URL",
    });
    const names = new Set(secrets.map(({ variable }) => variable));
    for (const key of envKeys) if (!names.has(key)) expect(sources.has(key), key).toBe(true);
  });
});
