/**
 * Several OpsCrew apps on one server (feature 013, US5): one record per app, the host record that
 * lists them, the shared parts set up once, and conflicts refused before any change.
 */
import { sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { deployApp, FakeHost } from "./__fixtures__/fake-host";
import {
  applyApproved,
  DEPLOY_KEY,
  desiredFor,
  hostRecord,
  planFor,
  portainerDesired,
  portainerPassword,
  provision,
  rejection,
  removeApp,
  SHOP_PROJECT,
  SHOP_REPOSITORY,
  TUNNEL_COMPOSE,
  TUNNEL_ID,
  tunnelDesired,
  tunnelToken,
} from "./__fixtures__/helpers";
import { AppRecordSchema } from "./facts";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { planHost, planTeardown, planUndo } from "./plan";
import type { DesiredHost, HostPlan } from "./types";

const BLOG_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBLOGBLOGBLOGBLOGBLOGBLOGBLOGBLOGBLOGBLOGBLOG opscrew-deploy";

const codes = (plan: HostPlan) => plan.findings.map((finding) => finding.code);
const changes = (plan: HostPlan) =>
  plan.steps.filter((step) => step.state === "change").map((step) => step.id);
const scopes = (plan: HostPlan) => plan.steps.map((step) => [step.id, step.scope]);

function blog(fake: FakeHost, overrides: Partial<DesiredHost> = {}): DesiredHost {
  return desiredFor(fake, {
    app: "blog",
    projectId: "blog-0123456789ab",
    deploy: { user: "deploy", publicKey: BLOG_KEY },
    hostnames: ["blog.example.com"],
    services: ["web", "db"],
    memoryMb: 768,
    ...overrides,
  });
}

/** "blog" served through a Cloudflare Tunnel of its own (`tunnelId`). */
function blogTunnel(fake: FakeHost, tunnelId = TUNNEL_ID): DesiredHost {
  return blog(fake, { access: "tunnel", tunnel: { compose: TUNNEL_COMPOSE, tunnelId } });
}

function appRecord(fake: FakeHost, app: string) {
  const text = fake.files.get(`/etc/opscrew/apps/${app}.json`);
  return text === undefined ? undefined : AppRecordSchema.parse(JSON.parse(text));
}

/** A server with "shop" provisioned and deployed (its web container and the shared edge). */
async function withShop(): Promise<FakeHost> {
  const fake = new FakeHost();
  await provision(fake);
  deployApp(fake, "shop");
  return fake;
}

/** A server with "shop" and "blog" provisioned and deployed. */
async function withTwo(): Promise<FakeHost> {
  const fake = await withShop();
  await provision(fake, blog(fake));
  deployApp(fake, "blog");
  return fake;
}

describe("a fresh server and the first app", () => {
  it("marks each item as shared or the app's own, and writes the app's record", async () => {
    const fake = new FakeHost();
    const { plan, result } = await provision(fake);
    expect(codes(plan)).toEqual([]);
    expect(scopes(plan)).toEqual([
      ["docker", "shared"],
      ["docker-daemon", "shared"],
      ["deploy-user", "shared"],
      ["deploy-key", "app"],
      ["sshd", "shared"],
      ["ufw", "shared"],
      ["fail2ban", "shared"],
      ["unattended-upgrades", "shared"],
      ["runtime-dirs", "shared"],
      ["app-dirs", "app"],
      ["app-record", "app"],
    ]);
    expect(result.applied).toEqual(plan.steps.map((step) => step.id));

    expect(appRecord(fake, "shop")).toEqual({
      schemaVersion: 1,
      app: "shop",
      projectId: "shop-0123456789ab",
      state: "active",
      access: "public",
      hostnames: ["shop.example.com", "www.shop.example.com"],
      folders: { app: "/srv/apps/shop", data: "/srv/data/shop" },
      composeProject: "shop",
      services: ["web"],
      memoryMb: 512,
      deployKey: DEPLOY_KEY,
    });
    expect(hostRecord(fake).apps).toEqual(["shop"]);
    expect(fake.files.has("/etc/opscrew/app.json")).toBe(false);
    for (const dir of ["/srv/edge", "/srv/apps", "/srv/data", "/srv/apps/shop", "/srv/data/shop"]) {
      expect(fake.dirs.get(dir), dir).toMatchObject({ owner: "deploy", mode: "750" });
    }
    expect(fake.dirs.has("/srv/app")).toBe(false);
    expect(fake.users.get("deploy")?.keys).toEqual([DEPLOY_KEY]);

    const again = await planFor(fake);
    expect(again.steps.every((step) => step.state === "in-place")).toBe(true);
  });

  it("covers the scope of each item with the plan hash", async () => {
    const fake = new FakeHost();
    const plan = await planFor(fake);
    const flipped: HostPlan = {
      ...plan,
      steps: plan.steps.map((step) =>
        step.id === "app-dirs" ? { ...step, scope: "shared" } : step,
      ),
    };
    expect(hostPlanHash(flipped)).not.toBe(hostPlanHash(plan));
  });
});

describe("a second app", () => {
  it("plans only its own items; the shared parts are already in place", async () => {
    const fake = await withShop();
    const plan = await planFor(fake, blog(fake));
    expect(codes(plan)).toEqual([]);
    expect(changes(plan)).toEqual(["deploy-key", "app-dirs", "app-record"]);
    for (const step of plan.steps) {
      expect(step.scope, step.id).toBe(step.state === "change" ? "app" : "shared");
    }
    // Both apps' deploy keys are authorized; the first app's key stays.
    expect(plan.steps.find((step) => step.id === "deploy-key")?.params).toEqual({
      user: "deploy",
      keys: [BLOG_KEY, DEPLOY_KEY].sort().join("\n"),
    });

    const shopContainers = fake.containers.map((container) => container.name);
    await applyApproved(fake, plan);
    expect(fake.containers.map((container) => container.name)).toEqual(shopContainers);
    expect(hostRecord(fake).apps).toEqual(["blog", "shop"]);
    expect(appRecord(fake, "blog")).toMatchObject({
      hostnames: ["blog.example.com"],
      services: ["db", "web"],
      memoryMb: 768,
    });
    expect(appRecord(fake, "shop")?.state).toBe("active");
    expect(fake.users.get("deploy")?.keys.sort()).toEqual([BLOG_KEY, DEPLOY_KEY].sort());
    expect(fake.dirs.get("/srv/apps/blog")).toMatchObject({ owner: "deploy", mode: "750" });
  });

  it("never weakens the SSH hardening another app on the server set up", async () => {
    // "shop" turned password logins off. With a password user added since, "blog" asks to keep
    // passwords on.
    const fake = await withShop();
    fake.users.set("bob", { uid: 1001, password: true, keys: [], groups: ["bob"] });
    const plan = await planFor(fake, blog(fake, { disablePasswords: false }));
    expect(codes(plan)).toEqual([]);
    expect(plan.steps.find((step) => step.id === "sshd")?.state).toBe("in-place");
    await applyApproved(fake, plan);
    expect(fake.files.get("/etc/ssh/sshd_config.d/10-opscrew.conf")).toContain(
      "PasswordAuthentication no",
    );
  });

  it("re-runs the first app's plan without touching the second app's key", async () => {
    const fake = await withTwo();
    const plan = await planFor(fake);
    expect(plan.steps.every((step) => step.state === "in-place")).toBe(true);
  });

  it("keeps the tunnel connector and Portainer of another app, and runs its own connector beside them", async () => {
    // "shop" is served directly, with Portainer on a subdomain through its tunnel connector.
    const fake = new FakeHost();
    const subdomain = { compose: TUNNEL_COMPOSE, tunnelId: TUNNEL_ID };
    await provision(fake, desiredFor(fake, { tunnel: subdomain, portainer: portainerDesired() }), {
      secrets: { tunnelToken: tunnelToken(), portainerPassword: portainerPassword() },
    });
    deployApp(fake, "shop");
    // Without a tunnel or Portainer of its own: both stay for "shop".
    const plain = await planFor(fake, blog(fake));
    expect(codes(plain)).toEqual([]);
    expect(plain.steps.some((step) => ["tunnel-connector", "portainer"].includes(step.id))).toBe(
      false,
    );
    // A tunnel of its own: its own connector, with its own token, next to the one of "shop".
    const other = { compose: TUNNEL_COMPOSE, tunnelId: "0a1b2c3d-2222-4e5f-8a9b-abcdefabcdef" };
    const tunnelled = await planFor(fake, blog(fake, { tunnel: other }));
    expect(codes(tunnelled)).toEqual([]);
    const connector = tunnelled.steps.find((step) => step.id === "tunnel-connector");
    expect(connector).toMatchObject({ state: "change", scope: "app" });
    expect(connector?.params).toMatchObject({ app: "blog", tunnelId: other.tunnelId });
    const shopToken = fake.files.get("/srv/opscrew/cloudflared/shop/tunnel.env");
    const blogToken = tunnelToken().replace("eyJ", "eyJblog");
    await applyApproved(fake, tunnelled, { secrets: { tunnelToken: blogToken } });
    expect(fake.files.get("/srv/opscrew/cloudflared/blog/tunnel.env")).toBe(
      `TUNNEL_TOKEN=${blogToken}\n`,
    );
    expect(fake.files.get("/srv/opscrew/cloudflared/shop/tunnel.env")).toBe(shopToken);
    expect(fake.files.get("/srv/opscrew/cloudflared/blog/tunnel.id")).toBe(`${other.tunnelId}\n`);
    expect(fake.containers.map((container) => container.project)).toEqual(
      expect.arrayContaining(["shop-tunnel", "blog-tunnel"]),
    );
    const facts = await inspectHost(fake);
    expect(facts.tunnels.map((item) => [item.app, item.tunnelId, item.running])).toEqual([
      ["blog", other.tunnelId, true],
      ["shop", TUNNEL_ID, true],
    ]);
  });

  it("refuses a tunnel connector whose Compose project is another app's name", async () => {
    const fake = new FakeHost();
    const other = { app: "shop-tunnel", projectId: "st-1", hostnames: ["st.example.com"] };
    await provision(fake, tunnelDesired(fake, other), { secrets: { tunnelToken: tunnelToken() } });
    deployApp(fake, "shop-tunnel", "tunnel");
    const plan = await planFor(fake, tunnelDesired(fake));
    expect(codes(plan)).toEqual(["tunnel-project-taken"]);
    expect(plan.findings[0]?.message).toContain('the OpsCrew app "shop-tunnel" on this server');
  });

  it("refuses a tunnel connector whose beside connector's project is another app's name", async () => {
    const fake = new FakeHost();
    const other = { app: "shop-tunnel-next", projectId: "stn-1", hostnames: ["stn.example.com"] };
    await provision(fake, tunnelDesired(fake, other), { secrets: { tunnelToken: tunnelToken() } });
    deployApp(fake, "shop-tunnel-next", "tunnel");
    const plan = await planFor(fake, tunnelDesired(fake));
    expect(codes(plan)).toEqual(["tunnel-project-taken"]);
    expect(plan.findings[0]?.message).toContain(
      'the OpsCrew app "shop-tunnel-next" on this server',
    );
  });
});

describe("an app without a domain answers every name on port 80", () => {
  it("is refused next to another app, naming it", async () => {
    const fake = await withShop();
    const plan = await planFor(fake, blog(fake, { hostnames: [] }));
    expect(codes(plan)).toEqual(["no-domain-shared"]);
    expect(plan.findings[0]?.message).toBe(
      'This app has no domain, so it would answer every request on port 80 of this server, and the OpsCrew app "shop" is already served here. Only an app with its own domain can share a server.',
    );
    await expect(applyApproved(fake, plan)).rejects.toThrow(/cannot change this server yet/);
    expect(fake.files.has("/etc/opscrew/apps/blog.json")).toBe(false);
  });

  it("keeps a second app off a server whose app has no domain", async () => {
    const fake = new FakeHost();
    await provision(fake, desiredFor(fake, { hostnames: [] }));
    deployApp(fake, "shop");
    const plan = await planFor(fake, blog(fake));
    expect(codes(plan)).toEqual(["no-domain-shared"]);
    expect(plan.findings[0]?.message).toContain(
      'The OpsCrew app "shop" on this server has no domain',
    );
    // A bot's record from an older OpsCrew reads the same: its next provision says it serves no web.
    expect(plan.findings[0]?.hint).toContain(
      'If "shop" serves no web (a bot or a worker), run opscrew provision again in its project instead',
    );
    // Alone on its server, an app without a domain is fine, and so is its own re-run.
    expect(codes(await planFor(fake, desiredFor(fake, { hostnames: [] })))).toEqual([]);
  });
});

describe("access modes: the apps on a server share its firewall", () => {
  const CF = { ipv4: ["173.245.48.0/20", "103.21.244.0/22"] };

  it("records how each app is served", async () => {
    const tunnelled = new FakeHost();
    await provision(tunnelled, tunnelDesired(tunnelled), {
      secrets: { tunnelToken: tunnelToken() },
    });
    expect(appRecord(tunnelled, "shop")?.access).toBe("tunnel");
    const filtered = new FakeHost();
    await provision(filtered, desiredFor(filtered, { webFilter: CF }));
    expect(appRecord(filtered, "shop")?.access).toBe("web-filter");
  });

  it("refuses a direct app next to one behind the web filter, and the other way round", async () => {
    const filtered = new FakeHost();
    await provision(filtered, desiredFor(filtered, { webFilter: CF }));
    const direct = await planFor(filtered, blog(filtered));
    expect(codes(direct)).toEqual(["access-mode-conflict"]);
    expect(direct.findings[0]?.message).toBe(
      `The OpsCrew app "shop" on this server is served behind Cloudflare's proxy, with the web ports open to Cloudflare's addresses only, and this app would be served directly on ports 80 and 443 (DNS only). The apps share the server's firewall: the filter that lets only Cloudflare reach the web ports would cut the direct app off, and without it the other app is open to everyone.`,
    );
    expect(direct.findings[0]?.hint).toMatch(/the same way as "shop"/);
    expect(direct.steps.find((step) => step.id === "app-record")?.state).toBe("blocked");

    const plain = await withShop();
    const behind = await planFor(plain, blog(plain, { webFilter: CF }));
    expect(codes(behind)).toEqual(["access-mode-conflict"]);
    expect(behind.findings[0]?.message).toContain('"shop" on this server is served directly');
  });

  it("refuses a tunnelled app next to a direct one: the open web ports would serve it too", async () => {
    const fake = await withShop();
    const plan = await planFor(fake, blogTunnel(fake));
    expect(codes(plan)).toEqual(["access-mode-conflict"]);
    expect(plan.findings[0]?.message).toContain("past its tunnel");
  });

  it("compares only the apps that take part: a website, or an app with public ports (108)", async () => {
    // A bot recorded first: `web: false`, no public port. Every way of serving fits beside it.
    const bot = { app: "bot", projectId: "bot-1", hostnames: [], web: false as const };
    const withBot = async () => {
      const fake = new FakeHost();
      await provision(fake, desiredFor(fake, bot));
      return fake;
    };
    for (const [site, secrets] of [
      [(fake: FakeHost) => desiredFor(fake), {}],
      [(fake: FakeHost) => desiredFor(fake, { webFilter: CF }), {}],
      [(fake: FakeHost) => tunnelDesired(fake), { tunnelToken: tunnelToken() }],
    ] as const) {
      const first = await withBot();
      const plan = await planFor(first, site(first));
      expect(codes(plan)).toEqual([]);

      // The other order: the bot joins the site's server.
      const later = new FakeHost();
      await provision(later, site(later), { secrets });
      expect(codes(await planFor(later, desiredFor(later, bot)))).toEqual([]);
    }
    // A public port brings the bot in: players and callers reach the server's own address.
    const filtered = new FakeHost();
    await provision(filtered, desiredFor(filtered, { webFilter: CF }));
    const ported = await planFor(
      filtered,
      desiredFor(filtered, { ...bot, publicPorts: ["3000/tcp"] }),
    );
    expect(codes(ported)).toContain("access-mode-conflict");
  });

  it("allows apps served the same way", async () => {
    const filtered = new FakeHost();
    await provision(filtered, desiredFor(filtered, { webFilter: CF }));
    const plan = await planFor(filtered, blog(filtered, { webFilter: CF }));
    expect(codes(plan)).toEqual([]);
    expect(changes(plan)).toEqual(["deploy-key", "app-dirs", "app-record"]);

    // Two tunnelled apps, each with its own connector.
    const tunnelled = new FakeHost();
    await provision(tunnelled, tunnelDesired(tunnelled), {
      secrets: { tunnelToken: tunnelToken() },
    });
    const second = await planFor(
      tunnelled,
      blogTunnel(tunnelled, "0a1b2c3d-2222-4e5f-8a9b-abcdefabcdef"),
    );
    expect(codes(second)).toEqual([]);
    expect(changes(second)).toEqual(["deploy-key", "app-dirs", "app-record", "tunnel-connector"]);
  });

  it("ignores the mode of an app removed with its data kept", async () => {
    const fake = await withShop();
    fake.volumes.set("shop", 1);
    await removeApp(fake, "shop", false);
    const plan = await planFor(fake, blogTunnel(fake));
    expect(codes(plan)).toEqual([]);
  });

  it("checks the mode again at apply time, before the first change", async () => {
    const fake = await withShop();
    const plan = await planFor(fake, blog(fake));
    const news = { ...appRecord(fake, "shop"), app: "news", projectId: "news-1" };
    fake.files.set(
      "/etc/opscrew/apps/news.json",
      JSON.stringify({
        ...news,
        access: "tunnel",
        hostnames: ["news.example.com"],
        composeProject: "news",
      }),
    );
    fake.calls.length = 0;
    const error = await rejection(applyApproved(fake, plan));
    expect(error.message).toContain('The OpsCrew app "news" on this server is served through');
    expect(fake.names()).toEqual(["privilege", "record.read", "apps.read"]);
  });
});

describe("a bot beside a website on a server the user owns (108, FR-10808)", () => {
  const CF = { ipv4: ["173.245.48.0/20", "103.21.244.0/22"] };
  const WEB = ["allow 80/tcp", "allow 443/tcp", "allow 443/udp"];
  const BOT_KEY =
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBOTBOTBOTBOTBOTBOTBOTBOTBOTBOTBOTBOTBOTB opscrew-deploy";
  const bot = (fake: FakeHost, overrides: Partial<DesiredHost> = {}) =>
    desiredFor(fake, {
      app: "bot",
      projectId: "bot-1",
      deploy: { user: "deploy", publicKey: BOT_KEY },
      hostnames: [],
      services: [],
      web: false,
      ...overrides,
    });
  const proxied = (fake: FakeHost) => desiredFor(fake, { webFilter: CF });
  const tunnelled = (fake: FakeHost) => tunnelDesired(fake);
  const direct = (fake: FakeHost) => desiredFor(fake);
  const secrets = { tunnelToken: tunnelToken() };
  const webRules = (fake: FakeHost) =>
    fake.ufwRules.filter((rule) => rule.comment === "opscrew-web").map((rule) => rule.rule);
  /** Whether the web filter is there, whole. */
  const filtered = (fake: FakeHost) =>
    fake.files.has("/usr/local/sbin/opscrew-web-filter") && fake.web4.chain !== null;
  /** `desired` planned again changes nothing. */
  const settled = async (fake: FakeHost, desired: DesiredHost) => {
    const plan = await planFor(fake, desired);
    expect(codes(plan)).toEqual([]);
    expect(changes(plan)).toEqual([]);
  };

  it.each([
    ["behind Cloudflare's proxy", proxied, WEB, true],
    ["served directly", direct, WEB, false],
    ["through a tunnel", tunnelled, [], false],
  ] as const)(
    "a site %s: both orders, each provisioned again, then each removed",
    async (_how, site, rules, filter) => {
      const there = (fake: FakeHost) => {
        expect(webRules(fake)).toEqual(rules);
        expect(filtered(fake)).toBe(filter);
      };
      const gone = (fake: FakeHost) => {
        expect(webRules(fake)).toEqual([]);
        expect(filtered(fake)).toBe(false);
      };
      for (const botFirst of [true, false]) {
        const both = async () => {
          const fake = new FakeHost();
          if (botFirst) {
            await provision(fake, bot(fake));
            gone(fake);
          }
          await provision(fake, site(fake), { secrets });
          there(fake);
          if (!botFirst) await provision(fake, bot(fake));
          there(fake);
          await settled(fake, bot(fake));
          await settled(fake, site(fake));
          // Nothing was taken away and put back: not even for a moment.
          expect(fake.webFilterLog).not.toContain("remove");
          expect(fake.ufwLog.filter((line) => line.startsWith("delete"))).toEqual([]);
          return fake;
        };
        const botLeaves = await both();
        await removeApp(botLeaves, "bot");
        there(botLeaves);
        await settled(botLeaves, site(botLeaves));

        const siteLeaves = await both();
        await removeApp(siteLeaves, "shop");
        gone(siteLeaves);
        await settled(siteLeaves, bot(siteLeaves));
        // Another project's site can come back.
        await provision(siteLeaves, site(siteLeaves), { secrets });
        there(siteLeaves);
      }
    },
  );

  it("the site's removal plan names both, and closes the ports before the filter goes", async () => {
    const fake = new FakeHost();
    await provision(fake, bot(fake));
    await provision(fake, proxied(fake));
    const facts = await inspectHost(fake);
    const opts = { deleteData: true, projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY };
    const plan = planTeardown(facts, { ...opts, app: "shop" }, "opscrew destroy");
    expect(changes(plan)).toEqual(["app-dirs", "ufw", "web-filter", "deploy-key", "app-record"]);
    expect(plan.steps.find((step) => step.id === "ufw")).toMatchObject({
      title: "Close the web ports (80/tcp, 443/tcp, 443/udp) in ufw",
      params: { webRemove: "80/tcp 443/tcp 443/udp" },
    });
    expect(plan.steps.find((step) => step.id === "web-filter")).toMatchObject({
      params: { remove: true },
      reason: expect.stringContaining("No other app on this server has a website."),
    });
    // The bot's own removal touches neither.
    const other = planTeardown(
      facts,
      { ...opts, app: "bot", projectId: "bot-1" },
      "opscrew destroy",
    );
    expect(changes(other)).toEqual(["app-dirs", "deploy-key", "app-record"]);
  });

  it("another website keeps both when one leaves", async () => {
    const fake = new FakeHost();
    await provision(fake, proxied(fake));
    await provision(fake, blog(fake, { webFilter: CF }));
    await provision(fake, bot(fake));
    await removeApp(fake, "shop");
    expect(webRules(fake)).toEqual(WEB);
    expect(filtered(fake)).toBe(true);
    await settled(fake, bot(fake));
    await removeApp(fake, "blog");
    expect(webRules(fake)).toEqual([]);
    expect(filtered(fake)).toBe(false);
  });

  it("a bot whose own login is through a tunnel's settings leaves a direct site's ports open", async () => {
    // The bot's project recorded the server as reached through a tunnel; it has no website.
    const fake = new FakeHost();
    await provision(fake, proxied(fake));
    const { plan } = await provision(
      fake,
      bot(fake, { ...tunnelDesired(fake), ...bot(fake), access: "tunnel" }),
      { secrets },
    );
    expect(codes(plan)).toEqual([]);
    expect(webRules(fake)).toEqual(WEB);
    expect(filtered(fake)).toBe(true);
  });

  it("a bot alone takes away what an earlier website left there", async () => {
    const fake = new FakeHost();
    await provision(fake, desiredFor(fake, { webFilter: CF }));
    // The same app, now without its website.
    const without = desiredFor(fake, { hostnames: [], web: false });
    const plan = await planFor(fake, without);
    expect(changes(plan)).toEqual(["ufw", "web-filter", "app-record"]);
    expect(plan.steps.find((step) => step.id === "ufw")?.reason).toContain(
      "OpsCrew's rules for the web ports go: no app on this server needs them.",
    );
    expect(plan.steps.find((step) => step.id === "web-filter")?.reason).toContain(
      "No app on this server is served directly behind Cloudflare's proxy.",
    );
    await applyApproved(fake, plan);
    expect(webRules(fake)).toEqual([]);
    expect(filtered(fake)).toBe(false);
    await settled(fake, without);
  });

  describe("the user's own web server on ports 80 and 443", () => {
    const own = (fake: FakeHost, port = 80) =>
      fake.listeners.push({ proto: "tcp", address: "0.0.0.0", port, process: "nginx" });
    /** OpsCrew's web rules on the server, as an older OpsCrew's bot (or a website) left them. */
    const leftOpen = async (fake: FakeHost) => {
      await provision(fake, desiredFor(fake));
      await provision(fake, bot(fake));
      expect(webRules(fake)).toEqual(WEB);
    };
    const ufw = (plan: HostPlan) => plan.steps.find((step) => step.id === "ufw");
    const stay = (port = 80) =>
      `OpsCrew's rules for the web ports stay: nginx on port ${port}/tcp isn't OpsCrew's, and its visitors need them.`;

    it("a bot's provision keeps OpsCrew's rules for them and says so, and closes them once it is gone", async () => {
      const fake = new FakeHost();
      // The bot of an older OpsCrew opened them.
      await provision(fake, bot(fake));
      for (const rule of WEB) fake.ufwRules.push({ rule, comment: "opscrew-web" });
      own(fake);
      const plan = await planFor(fake, bot(fake));
      expect(changes(plan)).toEqual([]);
      // A step in place shows its title alone.
      expect(ufw(plan)).toMatchObject({
        state: "in-place",
        params: { web: true },
        title: `Firewall (ufw) allows SSH (port 22). ${stay()}`,
      });
      const ports = await provision(fake, bot(fake, { publicPorts: ["3000/tcp"] }));
      expect(ufw(ports.plan)?.reason).toContain(stay());
      expect(webRules(fake)).toEqual(WEB);

      fake.listeners = fake.listeners.filter((listener) => listener.process !== "nginx");
      const closing = await planFor(fake, bot(fake, { publicPorts: ["3000/tcp"] }));
      expect(ufw(closing)).toMatchObject({
        state: "change",
        title: "Close the web ports (80/tcp, 443/tcp, 443/udp) in ufw",
      });
      await applyApproved(fake, closing);
      expect(webRules(fake)).toEqual([]);
      // With a rule to add as well, the title says both.
      for (const rule of WEB) fake.ufwRules.push({ rule, comment: "opscrew-web" });
      const both = await planFor(fake, bot(fake, { publicPorts: ["3000/tcp", "3001/tcp"] }));
      expect(ufw(both)?.title).toMatch(
        /^Add ufw rules for SSH .*, and close the web ports \(80\/tcp, 443\/tcp, 443\/udp\)$/,
      );
    });

    it("the last website's removal keeps them too", async () => {
      const fake = new FakeHost();
      await leftOpen(fake);
      own(fake, 443);
      const opts = { deleteData: true, projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY };
      const plan = planTeardown(
        await inspectHost(fake),
        { ...opts, app: "shop" },
        "opscrew destroy",
      );
      expect(ufw(plan)).toMatchObject({
        state: "in-place",
        title: `Keep the web ports (80/tcp, 443/tcp, 443/udp) open in ufw. ${stay(443)}`,
      });
      await removeApp(fake, "shop");
      expect(webRules(fake)).toEqual(WEB);

      const listenerGone = new FakeHost();
      await leftOpen(listenerGone);
      await removeApp(listenerGone, "shop");
      expect(webRules(listenerGone)).toEqual([]);
    });
  });

  it("only an app that uses the web ports keeps or closes them", async () => {
    // Rules an older OpsCrew left beside apps that need none.
    const leftBehind = (fake: FakeHost) => {
      for (const rule of WEB) fake.ufwRules.push({ rule, comment: "opscrew-web" });
    };
    // Another bot's removal is not the last website's: it closes nothing.
    const bots = new FakeHost();
    await provision(bots, bot(bots));
    await provision(
      bots,
      bot(bots, {
        app: "helper",
        projectId: "helper-1",
        deploy: { user: "deploy", publicKey: BLOG_KEY },
      }),
    );
    leftBehind(bots);
    await removeApp(bots, "bot");
    expect(webRules(bots)).toEqual(WEB);

    // A site through a tunnel uses none of them, so a bot's provision closes them.
    const tunnel = new FakeHost();
    await provision(tunnel, tunnelled(tunnel), { secrets });
    leftBehind(tunnel);
    await provision(tunnel, bot(tunnel));
    expect(webRules(tunnel)).toEqual([]);
  });

  it("a bot with a public port keeps today's refusals", async () => {
    for (const [site, code] of [
      [proxied, "access-mode-conflict"],
      [tunnelled, "access-mode-conflict"],
    ] as const) {
      const fake = new FakeHost();
      await provision(fake, site(fake), { secrets });
      const plan = await planFor(fake, bot(fake, { publicPorts: ["3000/tcp"] }));
      expect(codes(plan)).toContain(code);
    }
  });
});

describe("conflicts are refused before any change, naming the other app", () => {
  it("a hostname another app holds", async () => {
    const fake = await withShop();
    const plan = await planFor(
      fake,
      blog(fake, { hostnames: ["blog.example.com", "www.shop.example.com"] }),
    );
    expect(codes(plan)).toEqual(["hostname-taken"]);
    expect(plan.findings[0]?.message).toBe(
      'The OpsCrew app "shop" on this server already serves www.shop.example.com, and a hostname belongs to one app.',
    );
    await expect(applyApproved(fake, plan)).rejects.toThrow(/cannot change this server yet/);
  });

  it("an app name another project uses on the server", async () => {
    const fake = await withShop();
    const plan = await planFor(
      fake,
      desiredFor(fake, { projectId: "shop-other", hostnames: ["shop2.example.com"] }),
    );
    expect(codes(plan)).toEqual(["app-name-taken"]);
    expect(plan.findings[0]?.message).toContain('the OpsCrew app "shop"');
    expect(plan.findings[0]?.message).toContain("shop-0123456789ab");
  });

  it("the reserved name opscrew-edge", async () => {
    const fake = new FakeHost();
    const plan = await planFor(fake, desiredFor(fake, { app: "opscrew-edge" }));
    expect(codes(plan)).toEqual(["reserved-app-name"]);
    expect(plan.findings[0]?.message).toContain('"opscrew-edge"');
  });

  it("checks again at apply time, before the first change", async () => {
    const fake = await withShop();
    const plan = await planFor(fake, blog(fake));
    // Meanwhile another run put "news" on the server with blog's hostname.
    const news = { ...appRecord(fake, "shop"), app: "news", projectId: "news-1" };
    fake.files.set(
      "/etc/opscrew/apps/news.json",
      JSON.stringify({ ...news, hostnames: ["blog.example.com"], composeProject: "news" }),
    );
    fake.calls.length = 0;
    const error = await rejection(applyApproved(fake, plan));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain('The OpsCrew app "news" on this server already serves');
    expect(fake.names()).toEqual(["privilege", "record.read", "apps.read"]);
    expect(fake.files.has("/etc/opscrew/apps/blog.json")).toBe(false);
  });

  it("a damaged record of another app (OpsCrew cannot see its hostnames)", async () => {
    const fake = await withShop();
    fake.files.set("/etc/opscrew/apps/news.json", "{");
    expect(codes(await planFor(fake, blog(fake)))).toEqual(["app-record-damaged"]);
  });
});

describe("removing an app", () => {
  it("removes only the first app's own parts while another app remains; the edge stays", async () => {
    const fake = await withTwo();
    const plan = planTeardown(
      await inspectHost(fake),
      { deleteData: true, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(codes(plan)).toEqual([]);
    expect(plan.steps.map((step) => [step.id, step.state, step.scope])).toEqual([
      ["app-dirs", "change", "app"],
      ["deploy-key", "change", "app"],
      ["app-record", "change", "app"],
    ]);
    expect(plan.steps.find((step) => step.id === "deploy-key")?.params).toEqual({
      user: "deploy",
      keys: BLOG_KEY,
    });
    await applyApproved(fake, plan);
    expect(fake.containers.map((container) => container.project).sort()).toEqual([
      "blog",
      "opscrew-edge",
      "opscrew-edge",
    ]);
    expect(fake.dirs.has("/srv/apps/shop")).toBe(false);
    expect(fake.dirs.has("/srv/data/shop")).toBe(false);
    expect(fake.dirs.has("/srv/edge")).toBe(true);
    // Its site and kamal-proxy service leave the edge; the second app's stay.
    expect(fake.files.has("/srv/edge/sites/shop.caddy")).toBe(false);
    expect(fake.files.has("/srv/edge/sites/blog.caddy")).toBe(true);
    expect([...fake.proxyServices]).toEqual(["blog"]);
    expect(fake.files.has("/etc/opscrew/apps/shop.json")).toBe(false);
    expect(hostRecord(fake).apps).toEqual(["blog"]);
    expect(fake.users.get("deploy")?.keys).toEqual([BLOG_KEY]);
    // The second app's plan is still entirely in place.
    expect((await planFor(fake, blog(fake))).steps.every((s) => s.state === "in-place")).toBe(true);
  });

  it("removes the app's scheduled snapshots from the deploy user's crontab; other lines stay", async () => {
    const fake = await withShop();
    const line = (app: string) =>
      `0 * * * * sh /srv/apps/${app}/snapshot.sh take scheduled > /dev/null 2>&1 # opscrew-snapshots ${app}`;
    const own = "30 2 * * * /usr/local/bin/backup # opscrew-snapshots shop extra";
    fake.crontab = [line("shop"), line("shop-admin"), own];
    const facts = await inspectHost(fake);
    expect(facts.snapshotSchedules).toEqual(["shop", "shop-admin"]);
    const plan = planTeardown(
      facts,
      { deleteData: false, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(plan.steps.find((step) => step.id === "app-dirs")?.title).toBe(
      'Remove the app "shop": its containers, /srv/apps/shop, its site on the shared edge and its scheduled snapshots in the deploy user\'s crontab (its data in /srv/data/shop and Compose volumes stay)',
    );
    await applyApproved(fake, plan, { command: "opscrew destroy" });
    // Matched at the end of the line only: shop-admin's line and the user's own stay.
    expect(fake.crontab).toEqual([line("shop-admin"), own]);
    expect((await inspectHost(fake)).snapshotSchedules).toEqual(["shop-admin"]);
  });

  it("removes a schedule left behind by an earlier teardown, naming only what is left", async () => {
    const fake = await withShop();
    await removeApp(fake, "shop");
    fake.crontab = [
      "0 * * * * sh /srv/apps/shop/snapshot.sh take scheduled > /dev/null 2>&1 # opscrew-snapshots shop",
    ];
    const plan = planTeardown(
      await inspectHost(fake),
      { deleteData: true, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(changes(plan)).toEqual(["app-dirs"]);
    expect(plan.steps.find((step) => step.id === "app-dirs")?.reason).toBe(
      "Its line in the deploy user's crontab (other apps' lines stay).",
    );
    await applyApproved(fake, plan, { command: "opscrew destroy" });
    expect(fake.crontab).toEqual([]);
  });

  it("keeps the app's snapshots without deleteData, names them as kept, and deletes them with it", async () => {
    const fake = await withShop();
    const owner = { owner: "deploy", group: "deploy", mode: "700", entries: 0 };
    fake.dirs.set("/srv/apps/shop/.snapshots", owner);
    fake.files.set("/srv/apps/shop/.snapshots/20261106T190000Z/about.json", "{}");
    const facts = await inspectHost(fake);
    expect(facts.snapshotDirs).toEqual(["shop"]);
    const keep = planTeardown(
      facts,
      { deleteData: false, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    const step = keep.steps.find((item) => item.id === "app-dirs");
    expect(step?.title).toBe(
      'Remove the app "shop": its containers, /srv/apps/shop and its site on the shared edge (its data in /srv/data/shop, its snapshots in /srv/apps/shop/.snapshots and Compose volumes stay)',
    );
    expect(step?.reason).toContain("its snapshots in /srv/apps/shop/.snapshots, which stay.");
    await applyApproved(fake, keep, { command: "opscrew destroy" });
    // The rest of the folder goes; the snapshots and the record of the kept data stay.
    expect(fake.files.get("/srv/apps/shop/.snapshots/20261106T190000Z/about.json")).toBe("{}");
    expect(fake.files.has("/srv/apps/shop/compose.yaml")).toBe(false);
    expect(appRecord(fake, "shop")?.state).toBe("data-kept");
    const again = planTeardown(
      await inspectHost(fake),
      { deleteData: false, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(again.steps.find((item) => item.id === "app-dirs")).toMatchObject({
      state: "in-place",
      reason: "Only its snapshots in /srv/apps/shop/.snapshots are left, which stay.",
    });

    const wipe = planTeardown(
      await inspectHost(fake),
      { deleteData: true, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    const remove = wipe.steps.find((item) => item.id === "app-dirs");
    expect(remove?.state).toBe("change");
    expect(remove?.title).toContain(
      "and its data in /srv/data/shop, its snapshots in /srv/apps/shop/.snapshots and Compose volumes",
    );
    expect(remove?.reason).toContain("its snapshots in /srv/apps/shop/.snapshots.");
    await applyApproved(fake, wipe, { command: "opscrew destroy" });
    expect(fake.dirs.has("/srv/apps/shop")).toBe(false);
    expect(fake.files.has("/srv/apps/shop/.snapshots/20261106T190000Z/about.json")).toBe(false);
    expect((await inspectHost(fake)).snapshotDirs).toEqual([]);
  });

  it("keeps a game agent's world, backups and action log without deleteData, names them as kept, and deletes them with it", async () => {
    const fake = await withShop();
    const owner = { owner: "deploy", group: "deploy", mode: "755", entries: 0 };
    fake.dirs.set("/srv/apps/shop/game-data", owner);
    fake.dirs.set("/srv/apps/shop/game-backups", owner);
    fake.files.set("/srv/apps/shop/game-data/world/level.dat", "world");
    fake.files.set("/srv/apps/shop/game-backups/world/20261218T090000Z.tar.gz", "backup");
    fake.files.set("/srv/apps/shop/game-agent.audit.jsonl", "{}\n");
    const facts = await inspectHost(fake);
    expect(facts.gameData).toEqual([
      { app: "shop", name: "game-data" },
      { app: "shop", name: "game-backups" },
      { app: "shop", name: "game-agent.audit.jsonl" },
    ]);
    const keep = planTeardown(
      facts,
      { deleteData: false, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    const step = keep.steps.find((item) => item.id === "app-dirs");
    expect(step?.title).toBe(
      "Remove the app \"shop\": its containers, /srv/apps/shop and its site on the shared edge (its data in /srv/data/shop, the game's world and server files in /srv/apps/shop/game-data, the game's backups in /srv/apps/shop/game-backups, the game agent's action log in /srv/apps/shop/game-agent.audit.jsonl and Compose volumes stay)",
    );
    expect(step?.reason).toContain(
      "the game's world and server files in /srv/apps/shop/game-data, the game's backups in /srv/apps/shop/game-backups and the game agent's action log in /srv/apps/shop/game-agent.audit.jsonl, which stay.",
    );
    await applyApproved(fake, keep, { command: "opscrew destroy" });
    expect(fake.files.get("/srv/apps/shop/game-data/world/level.dat")).toBe("world");
    expect(fake.files.get("/srv/apps/shop/game-backups/world/20261218T090000Z.tar.gz")).toBe(
      "backup",
    );
    expect(fake.files.get("/srv/apps/shop/game-agent.audit.jsonl")).toBe("{}\n");
    expect(fake.files.has("/srv/apps/shop/compose.yaml")).toBe(false);
    expect(appRecord(fake, "shop")?.state).toBe("data-kept");
    const again = planTeardown(
      await inspectHost(fake),
      { deleteData: false, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(again.steps.find((item) => item.id === "app-dirs")).toMatchObject({
      state: "in-place",
      reason:
        "Only the game's world and server files in /srv/apps/shop/game-data, the game's backups in /srv/apps/shop/game-backups and the game agent's action log in /srv/apps/shop/game-agent.audit.jsonl are left, which stay.",
    });

    const wipe = planTeardown(
      await inspectHost(fake),
      { deleteData: true, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(wipe.steps.find((item) => item.id === "app-dirs")?.state).toBe("change");
    await applyApproved(fake, wipe, { command: "opscrew destroy" });
    expect(fake.dirs.has("/srv/apps/shop")).toBe(false);
    expect(fake.files.has("/srv/apps/shop/game-data/world/level.dat")).toBe(false);
    expect(fake.files.has("/srv/apps/shop/game-agent.audit.jsonl")).toBe(false);
    expect((await inspectHost(fake)).gameData).toEqual([]);
  });

  it("says the action log stays, in the singular, when it is all that is left", async () => {
    const fake = await withShop();
    fake.files.set("/srv/apps/shop/game-agent.audit.jsonl", "{}\n");
    const input = {
      deleteData: false,
      app: "shop",
      projectId: SHOP_PROJECT,
      repositoryUrl: SHOP_REPOSITORY,
    };
    const keep = planTeardown(await inspectHost(fake), input, "opscrew destroy");
    await applyApproved(fake, keep, { command: "opscrew destroy" });
    const again = planTeardown(await inspectHost(fake), input, "opscrew destroy");
    expect(again.steps.find((item) => item.id === "app-dirs")).toMatchObject({
      state: "in-place",
      reason:
        "Only the game agent's action log in /srv/apps/shop/game-agent.audit.jsonl is left, which stays.",
    });
  });

  it("keeps the app's record, and so its name, when a game's world is all its data", async () => {
    const fake = await withShop();
    const data = fake.dirs.get("/srv/data/shop");
    if (data !== undefined) data.entries = 0;
    fake.dirs.set("/srv/apps/shop/game-data", {
      owner: "deploy",
      group: "deploy",
      mode: "755",
      entries: 0,
    });
    fake.files.set("/srv/apps/shop/game-data/world/level.dat", "world");
    const facts = await inspectHost(fake);
    expect(facts.volumeProjects).not.toContain("shop");
    const keep = planTeardown(
      facts,
      { deleteData: false, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(keep.steps.find((item) => item.id === "app-record")?.params.keepData).toBe(true);
    await applyApproved(fake, keep, { command: "opscrew destroy" });
    expect(fake.files.get("/srv/apps/shop/game-data/world/level.dat")).toBe("world");
    expect(appRecord(fake, "shop")?.state).toBe("data-kept");
  });

  it("starts a stopped kamal-proxy to remove the app's route; one that cannot start stops the teardown", async () => {
    const fake = await withTwo();
    const proxy = fake.containers.find((container) => container.name.includes("kamal-proxy"));
    if (proxy === undefined) throw new Error("no kamal-proxy");
    proxy.stopped = true;
    fake.edgeUpFails = true;
    const error = await rejection(removeApp(fake, "shop"));
    expect(error.message).toContain("kamal-proxy did not start");
    expect(fake.proxyServices.has("shop")).toBe(true);
    // Run again once the edge can start: the route goes, and kamal-proxy runs for the other app.
    fake.edgeUpFails = false;
    await removeApp(fake, "shop");
    expect([...fake.proxyServices]).toEqual(["blog"]);
    expect(proxy.stopped).toBe(false);
  });

  it("removes a tunnelled app's own connector; the other app's connector keeps running", async () => {
    const fake = new FakeHost();
    await provision(fake, tunnelDesired(fake), { secrets: { tunnelToken: tunnelToken() } });
    deployApp(fake, "shop", "tunnel");
    const blogId = "0a1b2c3d-2222-4e5f-8a9b-abcdefabcdef";
    await provision(fake, blogTunnel(fake, blogId), { secrets: { tunnelToken: tunnelToken() } });
    deployApp(fake, "blog", "tunnel");
    const plan = planTeardown(
      await inspectHost(fake),
      { deleteData: true, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(plan.steps.map((step) => [step.id, step.scope])).toEqual([
      ["app-dirs", "app"],
      ["deploy-key", "app"],
      ["tunnel-connector", "app"],
      ["app-record", "app"],
    ]);
    expect(plan.steps.find((step) => step.id === "tunnel-connector")?.params).toEqual({
      remove: true,
      app: "shop",
    });
    await applyApproved(fake, plan, { command: "opscrew destroy" });
    expect(fake.files.has("/srv/opscrew/cloudflared/shop/tunnel.env")).toBe(false);
    expect(fake.files.has("/srv/opscrew/cloudflared/blog/tunnel.env")).toBe(true);
    expect(fake.containers.some((container) => container.project === "shop-tunnel")).toBe(false);
    expect(fake.containers.some((container) => container.project === "blog-tunnel")).toBe(true);
    const blogPlan = await planFor(fake, blogTunnel(fake, blogId));
    expect(blogPlan.steps.every((step) => step.state === "in-place")).toBe(true);
  });

  it("removes the edge with the last app: its containers, network, volumes and /srv/edge", async () => {
    const fake = await withShop();
    const plan = planTeardown(
      await inspectHost(fake),
      { deleteData: false, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(plan.steps.map((step) => [step.id, step.scope])).toEqual([
      ["app-dirs", "app"],
      ["edge", "shared"],
      ["app-record", "app"],
    ]);
    await applyApproved(fake, plan);
    expect(fake.containers).toEqual([]);
    expect(fake.volumes.has("opscrew-edge")).toBe(false);
    expect(fake.networks.has("opscrew-edge")).toBe(false);
    expect(fake.dirs.has("/srv/edge")).toBe(false);
    expect([...fake.files.keys()].some((path) => path.startsWith("/srv/edge/"))).toBe(false);
    // The hardening stays (it goes only with --undo-host); the data was kept.
    expect(fake.users.get("deploy")?.keys).toEqual([DEPLOY_KEY]);
    expect(fake.ufwActive).toBe(true);
    expect(fake.dirs.get("/srv/data/shop")?.entries).toBe(1);
    expect(hostRecord(fake).apps).toEqual([]);
  });

  it("keeps a record of the kept data, so only the same project can take it again", async () => {
    const fake = await withShop();
    fake.volumes.set("shop", 2);
    await applyApproved(
      fake,
      planTeardown(
        await inspectHost(fake),
        { deleteData: false, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
        "opscrew destroy",
      ),
    );
    expect(appRecord(fake, "shop")).toMatchObject({
      state: "data-kept",
      projectId: "shop-0123456789ab",
      hostnames: [],
      services: [],
      memoryMb: 0,
    });
    const again = await planFor(fake);
    expect(codes(again)).toEqual([]);
    expect(again.steps.find((step) => step.id === "app-record")?.params.ownProject).toBe(true);
    const other = await planFor(fake, desiredFor(fake, { projectId: "shop-other" }));
    expect(codes(other)).toEqual(["app-name-taken"]);
    // Its hostnames are free for another app.
    const taker = await planFor(fake, blog(fake, { hostnames: ["shop.example.com"] }));
    expect(codes(taker)).toEqual([]);
  });

  it("undoes the host only once no app is left, naming the apps still there", async () => {
    const fake = await withTwo();
    const plan = planUndo(
      await inspectHost(fake),
      { repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy --undo-host",
    );
    expect(codes(plan)).toEqual(["app-still-deployed"]);
    expect(plan.findings[0]?.message).toContain('"blog" and "shop"');
  });
});

describe("inspection", () => {
  it("reports every OpsCrew app on the server with its record", async () => {
    const fake = await withTwo();
    const facts = await inspectHost(fake);
    expect(
      facts.apps.map((app) => [app.name, app.record?.hostnames, app.record?.memoryMb]),
    ).toEqual([
      ["blog", ["blog.example.com"], 768],
      ["shop", ["shop.example.com", "www.shop.example.com"], 512],
    ]);
    expect(facts.record?.apps).toEqual(["blog", "shop"]);
    expect(new Set(facts.runtimeFiles.map((file) => file.app))).toEqual(new Set(["blog", "shop"]));
    expect(
      facts.runtimeFiles.find((file) => file.app === "blog" && file.name === "compose.yaml"),
    ).toMatchObject({ kind: "file" });
    // Each app's site on the edge, by its checksum.
    expect(
      facts.runtimeFiles.find((file) => file.app === "blog" && file.name === "site"),
    ).toMatchObject({
      kind: "file",
      sha256: sha256Hex(fake.files.get("/srv/edge/sites/blog.caddy") ?? ""),
    });
    expect(facts.dirs.map((dir) => dir.path)).toEqual([
      "/srv/edge",
      "/srv/apps",
      "/srv/data",
      "/srv/runners",
      "/srv/apps/blog",
      "/srv/apps/shop",
      "/srv/data/blog",
      "/srv/data/shop",
    ]);
  });

  it("reads whether an x86 CPU has AVX (for MongoDB) and the architecture", async () => {
    const withAvx = new FakeHost();
    expect(await inspectHost(withAvx)).toMatchObject({ arch: "amd64", avx: true });
    const old = new FakeHost();
    old.cpuFlags = "fpu vme de pse tsc msr pae mce cx8 apic sep mtrr sse sse2 ssse3 sse4_1 sse4_2";
    expect((await inspectHost(old)).avx).toBe(false);
    const arm = new FakeHost({ arch: "arm64" });
    expect(await inspectHost(arm)).toMatchObject({ arch: "arm64", machine: "aarch64", avx: false });
  });

  it("reads the running kernel, with the version Ubuntu's 7.0 kernels come from (for MongoDB)", async () => {
    const h = new FakeHost();
    expect((await inspectHost(h)).kernel).toEqual({ release: "6.8.0-90-generic" });
    h.kernel = ["7.0.0-31-generic", "#31-Ubuntu SMP", "Ubuntu 7.0.0-31.31-generic 7.0.14"];
    expect((await inspectHost(h)).kernel).toEqual({
      release: "7.0.0-31-generic",
      upstream: "7.0.14",
    });
  });
});

describe("planHost input", () => {
  it("refuses hostnames that are not lower-case domain names", async () => {
    const fake = new FakeHost();
    const facts = await inspectHost(fake);
    for (const hostnames of [["Shop.Example.com"], ["shop example.com"], ["shop"]]) {
      expect(() => planHost(facts, desiredFor(fake, { hostnames }), "opscrew provision")).toThrow(
        /hostnames/,
      );
    }
  });
});

describe("a plan made for other apps than are on the server now", () => {
  const ROTATED =
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIROTATEDROTATEDROTATEDROTATEDROTATEDROTATED opscrew-deploy";

  it("A: a last-app teardown is refused once another app joined, and the edge stays", async () => {
    const fake = await withShop();
    const teardown = planTeardown(
      await inspectHost(fake),
      { deleteData: false, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(teardown.otherApps).toEqual([]);
    expect(teardown.steps.some((step) => step.id === "edge")).toBe(true);
    await provision(fake, blog(fake));
    fake.calls.length = 0;
    const error = await rejection(applyApproved(fake, teardown, { command: "opscrew destroy" }));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toBe(
      'The OpsCrew apps on this server changed since this host plan was made (now "blog"), and its shared parts were planned for the apps as they were, so OpsCrew changes nothing.',
    );
    expect(error.hint).toBe(
      "Run opscrew destroy again to make a fresh host plan for the server as it is now, and approve that one.",
    );
    expect(fake.names()).toEqual(["privilege", "record.read", "apps.read"]);
    expect(fake.dirs.has("/srv/edge")).toBe(true);
    expect(fake.containers.some((container) => container.project === "opscrew-edge")).toBe(true);
    expect(appRecord(fake, "shop")?.state).toBe("active");
  });

  it("B: a deploy key rotation is refused once another app joined (its key would be revoked)", async () => {
    const fake = await withShop();
    const rotated = desiredFor(fake, { deploy: { user: "deploy", publicKey: ROTATED } });
    const rotation = await planFor(fake, rotated);
    expect(rotation.steps.find((step) => step.id === "deploy-key")?.params.keys).toBe(ROTATED);
    await provision(fake, blog(fake));
    const error = await rejection(applyApproved(fake, rotation));
    expect(error.message).toContain('changed since this host plan was made (now "blog")');
    expect(fake.users.get("deploy")?.keys.sort()).toEqual([BLOG_KEY, DEPLOY_KEY].sort());
    // Planned again, the rotation keeps blog's key.
    const fresh = await planFor(fake, rotated);
    expect(fresh.otherApps).toEqual([{ app: "blog", deployKey: BLOG_KEY }]);
    await applyApproved(fake, fresh);
    expect(fake.users.get("deploy")?.keys.sort()).toEqual([BLOG_KEY, ROTATED].sort());
  });

  it("an app that left changes the plan too (the shared parts were planned for it)", async () => {
    const fake = await withTwo();
    const plan = await planFor(fake, desiredFor(fake, { memoryMb: 640 }));
    expect(plan.otherApps).toEqual([{ app: "blog", deployKey: BLOG_KEY }]);
    await removeApp(fake, "blog");
    const error = await rejection(applyApproved(fake, plan));
    expect(error.message).toContain("(now none besides this one)");
  });
});

describe("removals leave what is not the app's own", () => {
  it("a /srv/edge of the user's own stays when the last app goes; only the edge's containers go", async () => {
    const fake = new FakeHost();
    const plan = await planFor(fake);
    // The user made /srv/edge between the plan and its apply: the record says it was there.
    fake.dirs.set("/srv/edge", { owner: "root", group: "root", mode: "755", entries: 1 });
    await applyApproved(fake, plan);
    const runtime = hostRecord(fake).changes.find((entry) => entry.step === "runtime-dirs");
    expect(runtime?.previous).toMatchObject({ edge: "present" });
    deployApp(fake, "shop");
    const teardown = planTeardown(
      await inspectHost(fake),
      { deleteData: false, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    const edge = teardown.steps.find((step) => step.id === "edge");
    expect(edge).toMatchObject({ params: { removeDir: false } });
    expect(edge?.reason).toContain("/srv/edge stays: it was there before OpsCrew.");
    await applyApproved(fake, teardown, { command: "opscrew destroy" });
    expect(fake.dirs.has("/srv/edge")).toBe(true);
    expect(fake.containers.some((container) => container.project === "opscrew-edge")).toBe(false);
    expect(fake.networks.has("opscrew-edge")).toBe(false);
  });

  it("refuses to remove an app whose record belongs to another project, naming it", async () => {
    const fake = await withShop();
    const plan = planTeardown(
      await inspectHost(fake),
      { deleteData: true, app: "shop", projectId: "shop-other", repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(codes(plan)).toEqual(["app-name-taken"]);
    expect(plan.findings[0]?.message).toContain("shop-0123456789ab");
    expect(plan.steps).toEqual([]);
  });

  it("deletes the Compose volumes of an app removed before with its data kept", async () => {
    const fake = await withShop();
    fake.volumes.set("shop", 2);
    await removeApp(fake, "shop", false);
    // Only its volumes are left: no containers, no folder, no data files.
    fake.dirs.delete("/srv/data/shop");
    expect(appRecord(fake, "shop")?.state).toBe("data-kept");
    const plan = planTeardown(
      await inspectHost(fake),
      { deleteData: true, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(plan.steps.find((step) => step.id === "app-dirs")?.state).toBe("change");
    await applyApproved(fake, plan, { command: "opscrew destroy" });
    expect(fake.volumes.has("shop")).toBe(false);
    expect(fake.files.has("/etc/opscrew/apps/shop.json")).toBe(false);
  });

  it("counts an app the host record lists without a record file as damaged: the edge stays", async () => {
    const fake = await withShop();
    const host = hostRecord(fake);
    fake.files.set("/etc/opscrew/host.json", JSON.stringify({ ...host, apps: ["news", "shop"] }));
    const plan = planTeardown(
      await inspectHost(fake),
      { deleteData: false, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(codes(plan)).toEqual(["app-record-damaged"]);
    expect(plan.findings[0]?.message).toContain('"news"');
    // Its own listing without a file is not damage: deleting its record frees the name.
    fake.files.delete("/etc/opscrew/apps/shop.json");
    fake.files.set("/etc/opscrew/host.json", JSON.stringify({ ...host, apps: ["shop"] }));
    const again = planTeardown(
      await inspectHost(fake),
      { deleteData: false, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(codes(again)).toEqual([]);
  });
});
