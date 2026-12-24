/** Which tests a server gets (feature 106, T10601: FR-10602 to FR-10604, FR-10619). */
import { benchmarkPlanHash } from "@opscrew/connector-ssh-host";
import { IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testPlan } from "../testing";
import { containersOf, factsOf, GB, MB, memoryOf } from "./__fixtures__/facts";
import { type ChooseOptions, chooseTests, INTERNET_TERMS, parseJobs, testTitle } from "./tests";

const choose = (options: Partial<ChooseOptions> = {}) =>
  chooseTests({ facts: factsOf(), server: "app", environment: "prod", ...options });
const ids = (choice: ReturnType<typeof choose>) => choice.plan.tests.map((test) => test.id);
const codes = (list: { id: string; code: string }[]) => list.map(({ id, code }) => `${id} ${code}`);

describe("the choice of tests", () => {
  it("gives a server without an app the CPU, the memory and the disk, and the CPU again", () => {
    const { plan, leftOut, now } = choose();
    expect(plan.tests.map((test) => test.id)).toEqual([
      "cpu-one",
      "cpu-all",
      "memory",
      "disk",
      "cpu-end",
    ]);
    expect([leftOut, now]).toEqual([[], []]);
    expect(plan).toMatchObject({ app: null, environment: "prod", mode: "docker", slower: [] });
    expect(plan.tools.downloads).toEqual([]);
    // What the user is told is the whole run: its parts and the tools before them.
    const parts = plan.tests.reduce((sum, test) => sum + test.seconds, 0);
    expect(plan.totalSeconds).toBeGreaterThan(parts + plan.tools.seconds);
    expect(plan.maxSeconds).toBeGreaterThan(plan.totalSeconds);
  });

  it("follows the app's plan: its web address, its database's own image and size", () => {
    const facts = factsOf({ containers: containersOf("shop"), apps: ["shop"] });
    const choice = choose({ facts, plan: testPlan() });
    expect(ids(choice)).toEqual([
      "cpu-one",
      "cpu-all",
      "memory",
      "disk",
      "tls",
      "web",
      "service-db",
      "cpu-end",
    ]);
    const { tests, apps, slower } = choice.plan;
    expect(tests.find((test) => test.kind === "web")).toMatchObject({
      container: { project: "shop", service: "app" },
      url: "http://127.0.0.1:3000/api/health",
    });
    expect(tests.find((test) => test.kind === "service")).toMatchObject({
      service: "postgres",
      server: { image: `postgres@sha256:${"a".repeat(64)}` },
    });
    expect([apps, slower]).toEqual([["shop"], ["shop"]]);
    expect(tests.map(testTitle)).toContain("PostgreSQL (db)");
  });

  it("measures every other app of OpsCrew's there, and the same database once", () => {
    const facts = factsOf({
      containers: [
        ...containersOf("shop"),
        ...containersOf("blog"),
        ...containersOf("mail", { app: "ghcr.io/acme/mail", cache: "valkey/valkey" }),
        // A container of the user's own isn't OpsCrew's to measure, but it gets slower too.
        ...containersOf("mine", { app: "nginx", db: "mysql" }),
      ],
      apps: ["blog", "mail", "shop"],
    });
    const choice = choose({ facts, plan: testPlan() });
    const own = ids(choice).filter((id) => /^(web|service)/.test(id));
    // The two databases are the same image and size only when the plan says so.
    expect(own).toEqual(
      expect.arrayContaining(["web", "web-blog", "web-mail", "service-db", "service-mail-cache"]),
    );
    expect(own.some((id) => id.includes("mine"))).toBe(false);
    expect(choice.plan.slower).toEqual(["blog", "mail", "mine", "shop"]);
    const twice = choose({
      facts: factsOf({
        containers: [...containersOf("blog"), ...containersOf("news")],
        apps: ["blog", "news"],
      }),
    });
    expect(ids(twice).filter((id) => id.startsWith("service"))).toEqual(["service-blog-db"]);
  });

  it("names another app whose web address it doesn't know, and tests one with two copies once", () => {
    const news = { app: "ghcr.io/acme/news" };
    const without = (project: string) =>
      containersOf(project, news).map(({ healthUrl: _url, ...container }) => container);
    const choice = choose({
      facts: factsOf({
        containers: [
          ...without("blog"),
          ...without("bot").map((container) => ({ ...container, webless: true as const })),
          ...containersOf("news", news),
          ...containersOf("news", news),
        ],
        apps: ["blog", "bot", "news"],
      }),
    });
    expect(codes(choice.leftOut)).toEqual(["web-blog no-address"]);
    expect(choice.leftOut[0]?.title).toBe("The web address of blog");
    expect(ids(choice).filter((id) => id.startsWith("web"))).toEqual(["web-news"]);
  });

  it("takes a job for a server without an app, and refuses one it doesn't know", () => {
    expect(ids(choose({ jobs: parseJobs("radio, valkey") }))).toEqual([
      "cpu-one",
      "cpu-all",
      "memory",
      "disk",
      "wake",
      "service-valkey",
      "cpu-end",
    ]);
    const web = choose({ jobs: ["web", "game"] });
    expect(ids(web)).toContain("tls");
    expect(codes(web.leftOut)).toEqual(["web no-address", "game no-address"]);
    expect(() => parseJobs("wbe")).toThrow(/no benchmark for "wbe"/);
    expect(() => parseJobs(" , ")).toThrow(/needs a job/);
  });

  it("asks a game its own status query, in its container or on the server itself", () => {
    const base = testPlan({ postgres: false });
    const game = (runtime?: string): DeployPlan =>
      ({
        ...base,
        gameServer: { ...(runtime ? { runtime } : {}), agent: { query: { port: 27015 } } },
      }) as unknown as DeployPlan;
    const boxed = choose({ plan: game() }).plan.tests.find((test) => test.kind === "game");
    expect(boxed).toMatchObject({ port: 27015, busy: true, container: { project: "shop" } });
    // A native game on a server without Docker: every tool unpacked, nothing installed.
    const native = choose({
      plan: game("linuxgsm"),
      facts: factsOf({ docker: false, games: ["opscrew-gamesrv-shop.service"] }),
    });
    expect(native.plan).toMatchObject({ mode: "host", units: ["opscrew-gamesrv-shop.service"] });
    expect(native.plan.slower).toEqual(["shop"]);
    const test = native.plan.tests.find((one) => one.kind === "game");
    expect(test).toMatchObject({ app: "shop", port: 27015 });
    expect(test).not.toHaveProperty("container");
    expect(ids(native)).toContain("wake");
    // What needs a container is named, not dropped in silence.
    expect(codes(native.leftOut)).toEqual(["web no-docker"]);
  });

  it("tests only the CPU, the disk and the network below 1 GB of memory", () => {
    const choice = choose({ facts: factsOf({ memory: memoryOf(0.5) }), plan: testPlan() });
    expect(ids(choice)).toEqual(["cpu-one", "cpu-all", "disk", "web", "cpu-end"]);
    expect(codes(choice.leftOut)).toEqual([
      "memory small-server",
      "tls small-server",
      "service-db small-server",
    ]);
  });

  it.each([1, 2, 4])("keeps to the memory of a server of %i GB", (gb) => {
    const facts = factsOf({ memory: memoryOf(gb) });
    const choice = choose({ facts, jobs: ["postgres", "opensearch"] });
    const memoryMb = facts.memory.totalBytes / MB;
    for (const test of choice.plan.tests) expect(test.memoryMb).toBeLessThan(memoryMb - 200);
    const opensearch = choice.plan.tests.some((test) => test.id === "service-opensearch");
    expect(opensearch).toBe(gb >= 2);
    if (!opensearch) expect(codes(choice.leftOut)).toContain("service-opensearch memory");
  });

  it("holds the same hash whatever is free at the moment, and tells what doesn't fit now", () => {
    const facts = factsOf({ containers: containersOf("shop"), apps: ["shop"] });
    const plan = testPlan();
    const first = choose({ facts, plan });
    const later = choose({
      facts: {
        ...facts,
        load: 1.9,
        stealPercent: 12,
        memory: {
          ...facts.memory,
          totalBytes: facts.memory.totalBytes - 9 * MB,
          availableBytes: 700 * MB,
        },
        disk: { ...facts.disk, freeBytes: 4 * GB },
        network: { ...facts.network, udpReceiveErrors: 99 },
      },
      plan,
    });
    expect(first.now).toEqual([]);
    expect(codes(later.now)).toEqual(["disk disk", "service-db memory"]);
    expect(benchmarkPlanHash(later.plan)).toBe(benchmarkPlanHash(first.plan));
    // Another server is another hash, also when it has the same hardware.
    const other = choose({ facts: { ...facts, serverId: "f".repeat(32) }, plan });
    expect(benchmarkPlanHash(other.plan)).not.toBe(benchmarkPlanHash(first.plan));
  });

  it("puts M-Lab's test in only when it was asked for, with the words the user agreed to", () => {
    expect(ids(choose())).not.toContain("internet");
    const { plan } = choose({ internet: true });
    expect(plan.tests.at(-1)).toMatchObject({ id: "internet", ...INTERNET_TERMS });
    expect(INTERNET_TERMS.consent).toContain(INTERNET_TERMS.privacyPolicy);
    expect(INTERNET_TERMS.consent).toMatch(/public IP address, and that can't be undone/);
    const without = choose({ internet: true, facts: factsOf({ docker: false }) });
    expect(codes(without.leftOut)).toEqual(["internet no-docker"]);
  });

  it("uses the disk that holds the apps' data, and a smaller file on a small one", () => {
    const data = { path: "/srv/data", totalBytes: 10 * GB, freeBytes: 8 * GB };
    const { plan } = choose({
      facts: factsOf({ disk: { totalBytes: 40 * GB, freeBytes: 30 * GB, data } }),
    });
    expect(plan.dataPath).toBe("/srv/data");
    expect(plan.tests.find((test) => test.kind === "disk")).toMatchObject({ fileMb: 512 });
  });

  it("works on bare metal with compressed swap and one core", () => {
    const { plan } = choose({
      facts: factsOf({
        virtualization: "none",
        cpu: { model: "Intel N100", cores: 1 },
        memory: { ...memoryOf(2), swapBytes: GB, swapUsedBytes: MB, zram: true },
      }),
      jobs: ["game"],
    });
    expect(plan.tests.map((test) => test.id)).toEqual([
      "cpu-one",
      "memory",
      "disk",
      "wake",
      "cpu-end",
    ]);
  });

  it("refuses a server no benchmark can run on, and changes nothing", () => {
    const refused = (facts: Parameters<typeof factsOf>[0]) => () =>
      choose({ facts: factsOf(facts) });
    const noArch = factsOf();
    delete noArch.arch;
    expect(() => choose({ facts: noArch })).toThrow(/neither x86-64 nor 64-bit Arm/);
    expect(refused({ systemd: false })).toThrow(/no systemd/);
    expect(refused({ docker: false, aptGet: false })).toThrow(/neither Docker nor/);
    expect(refused({ memory: memoryOf(4, 0.05) })).toThrow(/would stop at once.*Nothing was/);
    expect(refused({ disk: { totalBytes: 40 * GB, freeBytes: 2 * GB } })).toThrow(/2 GB alone/);
  });

  it("takes the image of a kind OpsCrew runs, by name, on another app there", () => {
    const facts = factsOf({
      containers: [
        { project: "maps", service: "db", image: IMAGES.postgis.ref, memoryBytes: 600 * MB },
      ],
      apps: ["maps"],
    });
    expect(choose({ facts }).plan.tests.find((test) => test.kind === "service")).toMatchObject({
      server: { image: IMAGES.postgis.ref, memoryMb: 600 },
    });
  });

  it("gives an app without a web address the wake test of a bot", () => {
    const base = testPlan({ postgres: false });
    const bot = DeployPlanSchema.parse({
      ...base,
      app: { name: "bot", healthCheck: { kind: "process" }, env: [] },
      deploy: { strategy: "recreate", drainSeconds: 30 },
    });
    expect(ids(choose({ plan: bot }))).toContain("wake");
    expect(ids(choose({ plan: bot }))).not.toContain("tls");
  });
});
