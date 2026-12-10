import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { RECORD_PATH } from "./constants";
import {
  ALLOY_APPS_DIR,
  ALLOY_COMPOSE_TEMPLATE_FILE,
  ALLOY_CONF_DIR,
  ALLOY_NEEDS_FILE,
  ALLOY_SERVER_CONFIG,
  ALLOY_SHARED_VERSION_FILE,
  alloyOwners,
  applyHostPlan,
  type HostFacts,
  hostPlanHash,
  inspectHost,
  needsEnvOf,
  planAddon,
  planTeardown,
  type SharedAlloyMeta,
} from "./index";
import { parseMonitoring } from "./parse";
import { stepScripts } from "./steps";

const SERVER_CFG = 'prometheus.exporter.unix "host" {}\n';
const CADDYFILE = "http:// {\n  respond 403\n}\n";
const SHOP_CFG = 'prometheus.scrape "app_shop__host" {}\n';
const BLOG_CFG = 'prometheus.scrape "app_blog__host" {}\n';

/** `@opscrew/iac-templates`' `renderSharedAlloyComposeTemplate()`, which the agents' tests compare it with. */
const COMPOSE_TMPL = readFileSync(
  new URL("./__fixtures__/alloy-compose.yaml.tmpl", import.meta.url),
  "utf8",
);

const SHOP_SHARED: SharedAlloyMeta = {
  version: 1,
  alloyVersion: "1.21.3",
  image:
    "grafana/alloy:v1.21.3@sha256:0000000000000000000000000000000000000000000000000000000000000001",
  proxyImage:
    "caddy:2.10.2-alpine@sha256:0000000000000000000000000000000000000000000000000000000000000002",
  alloyMb: 192,
  proxyMb: 32,
  networks: ["opscrew-edge", "shop_internal"],
};

const BLOG_SHARED: SharedAlloyMeta = {
  version: 1,
  alloyVersion: "1.22.0",
  image:
    "grafana/alloy:v1.22.0@sha256:0000000000000000000000000000000000000000000000000000000000000003",
  proxyImage:
    "caddy:2.10.2-alpine@sha256:0000000000000000000000000000000000000000000000000000000000000002",
  alloyMb: 256,
  proxyMb: 48,
  networks: ["blog_internal", "opscrew-edge"],
};

function sharedFiles(appConfName: string, appCfg: string): Record<string, string> {
  return {
    [ALLOY_SERVER_CONFIG]: SERVER_CFG,
    [appConfName]: appCfg,
    Caddyfile: CADDYFILE,
    [ALLOY_COMPOSE_TEMPLATE_FILE]: COMPOSE_TMPL,
  };
}

async function baseFacts(overrides: Partial<HostFacts> = {}): Promise<HostFacts> {
  const facts = await inspectHost(new FakeHost({ login: "root" }));
  return { ...facts, ...overrides };
}

describe("072: multi-app shared Alloy planning & parsing", () => {
  it("normalizes host.json addons.alloy across undefined, single string, and array", () => {
    expect(alloyOwners(undefined)).toEqual([]);
    expect(alloyOwners({})).toEqual([]);
    expect(alloyOwners({ alloy: "shop" })).toEqual(["shop"]);
    expect(alloyOwners({ alloy: ["blog", "shop"] })).toEqual(["blog", "shop"]);
  });

  it("parses shared Alloy inspection output including alloyshared 0 for unreadable stamps", () => {
    const hServer = sha256Hex(SERVER_CFG);
    const hCaddy = sha256Hex(CADDYFILE);
    const hTmpl = sha256Hex(COMPOSE_TMPL);
    const hShop = sha256Hex(SHOP_CFG);
    const hBlog = sha256Hex(BLOG_CFG);
    const parsed = parseMonitoring(
      [
        "alloyshared 1",
        `alloyfile ${ALLOY_SERVER_CONFIG} ${hServer}`,
        `alloyfile Caddyfile ${hCaddy}`,
        `alloyfile ${ALLOY_COMPOSE_TEMPLATE_FILE} ${hTmpl}`,
        "alloyapp shop grafanaCloud monitoring",
        `alloyappfile shop app-shop.alloy ${hShop}`,
        "alloyapppg shop shop-db-1",
        "alloyapp blog monitoring",
        `alloyappfile blog app-blog.alloy ${hBlog}`,
      ].join("\n"),
    );

    expect(parsed.alloy).toEqual({
      shared: true,
      sharedVersion: 1,
      destinations: ["grafanaCloud", "monitoring"],
      files: {
        [ALLOY_SERVER_CONFIG]: hServer,
        Caddyfile: hCaddy,
        [ALLOY_COMPOSE_TEMPLATE_FILE]: hTmpl,
      },
      apps: {
        shop: {
          destinations: ["grafanaCloud", "monitoring"],
          files: { "app-shop.alloy": hShop },
          postgresHost: "shop-db-1",
        },
        blog: {
          destinations: ["monitoring"],
          files: { "app-blog.alloy": hBlog },
        },
      },
    });

    const zeroStamp = parseMonitoring("alloyshared 0\nalloyapp shop monitoring\n");
    expect(zeroStamp.alloy?.shared).toBe(true);
    expect(zeroStamp.alloy?.sharedVersion).toBe(0);
  });

  it("refuses a second app with a migration hint when the first app is still in legacy single-file layout", async () => {
    const legacyFacts = await baseFacts({
      record: {
        schemaVersion: 1,
        apps: ["shop", "blog"],
        opscrewVersion: "0.2.14",
        changes: [],
        addons: { alloy: "shop" },
      },
      alloy: { destinations: ["monitoring"], files: {} },
    });

    expect(() =>
      planAddon("alloy", {
        app: "blog",
        runAs: "root",
        facts: legacyFacts,
        enable: {
          files: sharedFiles("app-blog.alloy", BLOG_CFG),
          server: "app",
          destinations: ["monitoring"],
          shared: BLOG_SHARED,
        },
      }),
    ).toThrow(/single-app layout for "shop"/);
  });

  it("allows a second app to join shared Alloy, detects idempotency, and plans partial vs final removal", async () => {
    const shopNeeds = needsEnvOf(SHOP_SHARED);
    const sharedFacts = await baseFacts({
      record: {
        schemaVersion: 1,
        apps: ["blog", "shop"],
        opscrewVersion: "0.2.15",
        changes: [],
        addons: { alloy: "shop" },
      },
      addons: {
        beszel: {
          installed: false,
          composeSha256: null,
          running: false,
          secretFile: false,
          dataVolume: false,
          tunnelId: null,
        },
        alloy: {
          installed: true,
          composeSha256: null,
          running: true,
          secretFile: true,
          dataVolume: false,
          tunnelId: null,
        },
        monitoring: {
          installed: false,
          composeSha256: null,
          running: false,
          secretFile: false,
          dataVolume: false,
          tunnelId: null,
        },
      },
      containers: [
        { name: "opscrew-alloy-alloy-1", project: "opscrew-alloy", ports: "", running: true },
        { name: "opscrew-alloy-proxy-1", project: "opscrew-alloy", ports: "", running: true },
      ],
      alloy: {
        shared: true,
        sharedVersion: 1,
        destinations: ["monitoring"],
        files: {
          [ALLOY_SERVER_CONFIG]: sha256Hex(SERVER_CFG),
          Caddyfile: sha256Hex(CADDYFILE),
          [ALLOY_COMPOSE_TEMPLATE_FILE]: sha256Hex(COMPOSE_TMPL),
        },
        apps: {
          shop: {
            destinations: ["monitoring"],
            files: {
              "app-shop.alloy": sha256Hex(SHOP_CFG),
              [ALLOY_NEEDS_FILE]: sha256Hex(shopNeeds),
            },
            postgresHost: "shop-db-1",
          },
        },
      },
    });

    // App 1 ("shop") is already in-place.
    const shopPlan = planAddon("alloy", {
      app: "shop",
      runAs: "root",
      facts: sharedFacts,
      enable: {
        files: sharedFiles("app-shop.alloy", SHOP_CFG),
        server: "app",
        destinations: ["monitoring"],
        postgresHost: "shop-db-1",
        shared: SHOP_SHARED,
      },
    });
    expect(shopPlan.steps[0]?.state).toBe("in-place");

    // App 2 ("blog") joins without refusal.
    const blogPlan = planAddon("alloy", {
      app: "blog",
      runAs: "root",
      facts: sharedFacts,
      enable: {
        files: sharedFiles("app-blog.alloy", BLOG_CFG),
        server: "app",
        destinations: ["monitoring"],
        postgresHost: "blog-db-1",
        shared: BLOG_SHARED,
      },
    });
    expect(blogPlan.steps[0]?.state).toBe("change");
    expect(blogPlan.steps[0]?.params.shared).toBe(true);

    // Partial removal of "blog" when both apps are active sets keepShared: true.
    const bothFacts = await baseFacts({
      ...sharedFacts,
      record: { ...sharedFacts.record!, addons: { alloy: ["blog", "shop"] } },
      alloy: {
        ...sharedFacts.alloy!,
        apps: {
          ...sharedFacts.alloy!.apps!,
          blog: { destinations: ["monitoring"], files: { "app-blog.alloy": sha256Hex(BLOG_CFG) } },
        },
      },
    });
    const removeBlog = planAddon("alloy", {
      app: "blog",
      runAs: "root",
      facts: bothFacts,
      disable: {},
    });
    expect(removeBlog.steps[0]?.params.keepShared).toBe(true);

    // Teardown of "blog" while "shop" remains also removes only blog's Alloy part.
    const teardownBlog = planTeardown(
      bothFacts,
      { deleteData: false, app: "blog", projectId: "proj-blog" },
      "opscrew destroy",
    );
    const alloyStep = teardownBlog.steps.find((s) => s.id === "alloy");
    expect(alloyStep?.params.keepShared).toBe(true);

    // Disabling the last app ("shop") sets keepShared: false.
    const removeShop = planAddon("alloy", {
      app: "shop",
      runAs: "root",
      facts: sharedFacts,
      disable: {},
    });
    expect(removeShop.steps[0]?.params.keepShared).toBe(false);
  });

  it("refuses in applyHostPlan if a final removal plan (keepShared: false) arrives after another app joined host.json", async () => {
    const shopOnlyFacts = await baseFacts({
      record: {
        schemaVersion: 1,
        apps: ["shop"],
        opscrewVersion: "0.2.15",
        changes: [],
        addons: { alloy: "shop" },
      },
      addons: {
        beszel: {
          installed: false,
          composeSha256: null,
          running: false,
          secretFile: false,
          dataVolume: false,
          tunnelId: null,
        },
        alloy: {
          installed: true,
          composeSha256: null,
          running: true,
          secretFile: true,
          dataVolume: false,
          tunnelId: null,
        },
        monitoring: {
          installed: false,
          composeSha256: null,
          running: false,
          secretFile: false,
          dataVolume: false,
          tunnelId: null,
        },
      },
      alloy: {
        shared: true,
        sharedVersion: 1,
        destinations: ["monitoring"],
        files: {},
        apps: { shop: { destinations: ["monitoring"], files: {} } },
      },
    });
    const staleRemovePlan = planAddon("alloy", {
      app: "shop",
      runAs: "root",
      facts: shopOnlyFacts,
      disable: {},
    });
    expect(staleRemovePlan.steps[0]?.params.keepShared).toBe(false);

    // By apply time, "blog" has joined host.json's addons.alloy!
    const fake = new FakeHost({ login: "root" });
    fake.files.set(
      RECORD_PATH,
      JSON.stringify({
        schemaVersion: 1,
        apps: ["blog", "shop"],
        opscrewVersion: "0.2.15",
        changes: [],
        addons: { alloy: ["blog", "shop"] },
      }),
    );

    await expect(
      applyHostPlan(fake, staleRemovePlan, {
        approvedHash: hostPlanHash(staleRemovePlan),
        command: "opscrew addon disable grafana-cloud",
        verifyLogin: async () => true,
      }),
    ).rejects.toThrow(/another app.*blog.*joined Grafana Alloy/i);
  });
});

describe("072: POSIX sh execution of shared Alloy scripts", () => {
  function toPosix(p: string): string {
    return p.replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`);
  }

  function runSharedScript(
    script: string,
    opts: { root: string; bin: string; stdin?: string },
  ): { ok: boolean; stdout: string; stderr: string } {
    const posixRoot = toPosix(opts.root);
    const posixBin = toPosix(opts.bin);
    const patched = script
      .replaceAll("/srv/opscrew", `${posixRoot}/srv/opscrew`)
      .replaceAll("/srv/apps", `${posixRoot}/srv/apps`)
      .replace(
        "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        `PATH=${posixBin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
      );
    const scriptFile = `${opts.root}/run-${Math.random().toString(36).slice(2)}.sh`;
    writeFileSync(scriptFile, patched, "utf8");
    try {
      const stdout = execFileSync("sh", ["-eu", toPosix(scriptFile)], {
        input: opts.stdin ?? "",
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      });
      return { ok: true, stdout, stderr: "" };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string };
      return { ok: false, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    } finally {
      rmSync(scriptFile, { force: true });
    }
  }

  function makeHarness() {
    const root = mkdtempSync(join(tmpdir(), "opscrew-072-sh-")).replaceAll("\\", "/");
    const bin = `${root}/bin`;
    const state = `${root}/state`;
    mkdirSync(bin, { recursive: true });
    mkdirSync(state, { recursive: true });
    const shim = (name: string, body: string) => {
      const p = `${bin}/${name}`;
      writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      chmodSync(p, 0o755);
    };
    shim("getent", "exit 0");
    shim("id", 'if [ "$1" = "-u" ]; then echo 1000; else echo 1000; fi');
    shim("chown", "exit 0");
    shim("chmod", "exit 0");
    shim(
      "flock",
      `S=${toPosix(state)}
echo "$*" >> "$S/flock.log"
if [ -f "$S/vanish" ]; then rm -rf "$(cat "$S/vanish")"; fi
exit 0`,
    );
    shim(
      "install",
      'while [ "$#" -gt 0 ]; do case "$1" in -d) shift ;; -m) shift 2 ;; *) mkdir -p "$1"; shift ;; esac; done',
    );
    shim(
      "docker",
      `S=${toPosix(state)}
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  if [ -f "$S/missing-image" ]; then exit 1; fi
  exit 0
fi
if [ "$1" = "pull" ]; then
  echo "$*" >> "$S/pull.log"
  if [ -f "$S/fail-pull" ]; then echo "manifest unknown" >&2; exit 1; fi
  exit 0
fi
if [ "$1" = "run" ]; then
  echo "$*" >> "$S/validate.log"
  if [ -f "$S/fail-validate" ]; then echo "duplicate label app_blog__host" >&2; exit 1; fi
  exit 0
fi
if [ "$1" = "compose" ]; then
  echo "$*" >> "$S/compose.log"
  case "$*" in
    *" config --services") printf 'alloy\\nproxy\\n' ;;
    *" ps --services --status running") if [ -f "$S/up" ]; then printf 'alloy\\nproxy\\n'; fi ;;
    *" up -d"*) touch "$S/up" ;;
    *" down"*) rm -f "$S/up" ;;
  esac
  exit 0
fi
exit 0`,
    );
    return { root, bin, state, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }

  it("serialises with flock, sums memory in YAML compose, separates pull vs validate errors, enforces version/owner guards, and removes cleanly", async () => {
    const h = makeHarness();
    try {
      const empty = await baseFacts({
        record: { schemaVersion: 1, apps: ["shop", "blog"], opscrewVersion: "0.2.15", changes: [] },
      });
      // 1. App A ("shop") sets up shared Alloy.
      const shopPlan = planAddon("alloy", {
        app: "shop",
        runAs: "root",
        facts: empty,
        enable: {
          files: sharedFiles("app-shop.alloy", SHOP_CFG),
          server: "app",
          destinations: ["grafanaCloud", "monitoring"],
          postgresHost: "shop-db-1",
          shared: SHOP_SHARED,
        },
      });
      const shopScripts = stepScripts(shopPlan, shopPlan.steps[0]!);
      expect(shopScripts.apply).toContain("flock -w 300 9");

      const r1 = runSharedScript(shopScripts.apply, {
        root: h.root,
        bin: h.bin,
        stdin: "glc_token_shop\npgpassShop12345678\n",
      });
      expect(r1.ok, r1.stderr).toBe(true);
      const alloyDir = `${h.root}/srv/opscrew/addons/alloy`;
      expect(readFileSync(`${h.state}/flock.log`, "utf8")).toContain("-w 300 9");
      expect(readFileSync(`${alloyDir}/${ALLOY_CONF_DIR}/app-shop.alloy`, "utf8")).toBe(SHOP_CFG);
      expect(
        readFileSync(`${alloyDir}/${ALLOY_APPS_DIR}/shop/grafana_cloud_credential`, "utf8"),
      ).toBe("glc_token_shop");
      expect(readFileSync(`${h.state}/validate.log`, "utf8")).toContain(
        "validate /etc/alloy/conf.d",
      );

      // 2. App B ("blog") fails docker pull vs alloy validate -> distinct stderr, live files untouched!
      const blogPlan = planAddon("alloy", {
        app: "blog",
        runAs: "root",
        facts: await baseFacts({
          record: {
            schemaVersion: 1,
            apps: ["shop", "blog"],
            opscrewVersion: "0.2.15",
            changes: [],
            addons: { alloy: "shop" },
          },
          alloy: {
            shared: true,
            sharedVersion: 1,
            destinations: ["monitoring"],
            files: {},
            apps: {},
          },
        }),
        enable: {
          files: sharedFiles("app-blog.alloy", BLOG_CFG),
          server: "app",
          destinations: ["monitoring"],
          postgresHost: "blog-db-1",
          shared: BLOG_SHARED,
        },
      });
      const blogScripts = stepScripts(blogPlan, blogPlan.steps[0]!);

      writeFileSync(`${h.state}/missing-image`, "1");
      writeFileSync(`${h.state}/fail-pull`, "1");
      const rPullFail = runSharedScript(blogScripts.apply, {
        root: h.root,
        bin: h.bin,
        stdin: "pgpassBlog12345678\n",
      });
      expect(rPullFail.ok).toBe(false);
      expect(rPullFail.stderr).toContain("Could not pull Grafana Alloy image");
      expect(rPullFail.stderr).toContain("manifest unknown");
      expect(existsSync(`${alloyDir}/${ALLOY_CONF_DIR}/app-blog.alloy`)).toBe(false);
      rmSync(`${h.state}/missing-image`);
      rmSync(`${h.state}/fail-pull`);

      writeFileSync(`${h.state}/fail-validate`, "1");
      const rValFail = runSharedScript(blogScripts.apply, {
        root: h.root,
        bin: h.bin,
        stdin: "pgpassBlog12345678\n",
      });
      expect(rValFail.ok).toBe(false);
      expect(rValFail.stderr).toContain("alloy validate failed");
      expect(rValFail.stderr).toContain("duplicate label app_blog__host");
      expect(existsSync(`${alloyDir}/${ALLOY_CONF_DIR}/app-blog.alloy`)).toBe(false);
      expect(readFileSync(`${alloyDir}/${ALLOY_CONF_DIR}/app-shop.alloy`, "utf8")).toBe(SHOP_CFG);
      rmSync(`${h.state}/fail-validate`);

      // 3. Newer shared version stamp (2) refuses downgrade on apply AND leaves compose.yaml untouched!
      const composeBeforeV2 = readFileSync(`${alloyDir}/compose.yaml`, "utf8");
      writeFileSync(`${alloyDir}/${ALLOY_SHARED_VERSION_FILE}`, "2\n");
      const rDowngrade = runSharedScript(blogScripts.apply, {
        root: h.root,
        bin: h.bin,
        stdin: "pgpassBlog12345678\n",
      });
      expect(rDowngrade.ok).toBe(false);
      expect(rDowngrade.stderr).toContain("newer shared layout (v2)");
      expect(rDowngrade.stderr).toContain("Update OpsCrew");
      expect(readFileSync(`${alloyDir}/compose.yaml`, "utf8")).toBe(composeBeforeV2);
      expect(existsSync(`${alloyDir}/${ALLOY_CONF_DIR}/app-blog.alloy`)).toBe(false);

      // Restore stamp to 1 so blog joins cleanly.
      writeFileSync(`${alloyDir}/${ALLOY_SHARED_VERSION_FILE}`, "1\n");
      const r2 = runSharedScript(blogScripts.apply, {
        root: h.root,
        bin: h.bin,
        stdin: "pgpassBlog12345678\n",
      });
      expect(r2.ok, r2.stderr).toBe(true);
      expect(readFileSync(`${alloyDir}/${ALLOY_CONF_DIR}/app-blog.alloy`, "utf8")).toBe(BLOG_CFG);

      // Assembled compose.yaml sums ALLOY_MB (192+256=448m), takes max proxy memory (48m),
      // newest image (v1.22.0), unioned networks, and preserves template hardening.
      const composeText = readFileSync(`${alloyDir}/compose.yaml`, "utf8");
      expect(composeText).toContain("v1.22.0");
      expect(composeText).toContain("hostname: opscrew-alloy");
      expect(composeText).toContain("mem_limit: 448m");
      expect(composeText).toContain("memswap_limit: 448m");
      expect(composeText).toContain(`GOMEMLIMIT: ${Math.floor((448 * 80) / 100)}MiB`);
      expect(composeText).toContain("mem_limit: 48m");
      expect(composeText).toContain("memswap_limit: 48m");
      expect(composeText).toContain("cap_drop:\n      - ALL");
      expect(composeText).toContain("no-new-privileges:true");
      expect(composeText).toContain("read_only: true");
      expect(composeText).toContain("max-size: 10m");
      expect(composeText).toContain("- blog_internal");
      expect(composeText).toContain("- opscrew-edge");
      expect(composeText).toContain("- shop_internal");
      expect(composeText).not.toContain("@@");

      // 4. Stale final removal (KEEP_SHARED=false) while another app folder exists in apps/ refuses!
      const staleRemoveShop = planAddon("alloy", {
        app: "shop",
        runAs: "root",
        facts: await baseFacts({
          record: {
            schemaVersion: 1,
            apps: ["shop"],
            opscrewVersion: "0.2.15",
            changes: [],
            addons: { alloy: "shop" },
          },
          alloy: {
            shared: true,
            sharedVersion: 1,
            destinations: ["grafanaCloud", "monitoring"],
            files: {},
            apps: { shop: { destinations: ["grafanaCloud", "monitoring"], files: {} } },
          },
        }),
        disable: {},
      });
      const removeShopScript = stepScripts(staleRemoveShop, staleRemoveShop.steps[0]!).apply;
      expect(removeShopScript).toContain("flock -w 300 9");
      const rStaleFinal = runSharedScript(removeShopScript, { root: h.root, bin: h.bin });
      expect(rStaleFinal.ok).toBe(false);
      expect(rStaleFinal.stderr).toContain("Another app joined Grafana Alloy");
      expect(existsSync(`${alloyDir}/${ALLOY_CONF_DIR}/app-blog.alloy`)).toBe(true);

      // 5. Partial removal also refuses downgrade if stamp > SHARED_VERSION.
      const removeBlog = planAddon("alloy", {
        app: "blog",
        runAs: "root",
        facts: await baseFacts({
          record: {
            schemaVersion: 1,
            apps: ["shop", "blog"],
            opscrewVersion: "0.2.15",
            changes: [],
            addons: { alloy: ["blog", "shop"] },
          },
          alloy: {
            shared: true,
            sharedVersion: 1,
            destinations: ["monitoring"],
            files: {},
            apps: {
              shop: { destinations: ["grafanaCloud", "monitoring"], files: {} },
              blog: { destinations: ["monitoring"], files: {} },
            },
          },
        }),
        disable: {},
      });
      const removeBlogScript = stepScripts(removeBlog, removeBlog.steps[0]!).apply;
      writeFileSync(`${alloyDir}/${ALLOY_SHARED_VERSION_FILE}`, "2\n");
      const rRemDowngrade = runSharedScript(removeBlogScript, { root: h.root, bin: h.bin });
      expect(rRemDowngrade.ok).toBe(false);
      expect(rRemDowngrade.stderr).toContain("newer shared layout (v2)");
      expect(existsSync(`${alloyDir}/${ALLOY_CONF_DIR}/app-blog.alloy`)).toBe(true);

      // Restore stamp to 1 -> partial removal of blog drops blog_internal and shrinks memory back to 192m.
      writeFileSync(`${alloyDir}/${ALLOY_SHARED_VERSION_FILE}`, "1\n");
      const rRemBlog = runSharedScript(removeBlogScript, { root: h.root, bin: h.bin });
      expect(rRemBlog.ok, rRemBlog.stderr).toBe(true);
      // The remaining apps' files are validated with their image, not the departing blog's.
      const lastValidate = readFileSync(`${h.state}/validate.log`, "utf8").trim().split("\n").pop();
      expect(lastValidate).toContain("grafana/alloy:v1.21.3");
      expect(existsSync(`${alloyDir}/${ALLOY_CONF_DIR}/app-blog.alloy`)).toBe(false);
      expect(existsSync(`${alloyDir}/${ALLOY_APPS_DIR}/blog`)).toBe(false);
      expect(existsSync(`${alloyDir}/${ALLOY_CONF_DIR}/app-shop.alloy`)).toBe(true);
      const afterPartial = readFileSync(`${alloyDir}/compose.yaml`, "utf8");
      expect(afterPartial).toContain("v1.21.3");
      expect(afterPartial).toContain("mem_limit: 192m");
      expect(afterPartial).toContain("- opscrew-edge");
      expect(afterPartial).toContain("- shop_internal");
      expect(afterPartial).not.toContain("blog_internal");

      // 6. A partial removal of shop (keepShared: true, planned while blog was still there) that
      // turns out to be the last one removes the whole shared Alloy.
      expect(existsSync(`${h.state}/up`)).toBe(true);
      const lateRemoveShop = planAddon("alloy", {
        app: "shop",
        runAs: "root",
        facts: await baseFacts({
          record: {
            schemaVersion: 1,
            apps: ["shop", "blog"],
            opscrewVersion: "0.2.15",
            changes: [],
            addons: { alloy: ["blog", "shop"] },
          },
          alloy: {
            shared: true,
            sharedVersion: 1,
            destinations: ["grafanaCloud", "monitoring"],
            files: {},
            apps: {
              shop: { destinations: ["grafanaCloud", "monitoring"], files: {} },
              blog: { destinations: ["monitoring"], files: {} },
            },
          },
        }),
        disable: {},
      });
      expect(lateRemoveShop.steps[0]?.params.keepShared).toBe(true);
      const lateScripts = stepScripts(lateRemoveShop, lateRemoveShop.steps[0]!);
      const rLate = runSharedScript(lateScripts.apply, { root: h.root, bin: h.bin });
      expect(rLate.ok, rLate.stderr).toBe(true);
      expect(existsSync(alloyDir)).toBe(false);
      expect(existsSync(`${h.state}/up`)).toBe(false);
      expect(readFileSync(`${h.state}/compose.log`, "utf8")).toContain("down --remove-orphans -v");
      const rLateVerify = runSharedScript(lateScripts.verify, { root: h.root, bin: h.bin });
      expect(rLateVerify.ok, rLateVerify.stderr).toBe(true);
      const rLateCheck = runSharedScript(lateScripts.check, { root: h.root, bin: h.bin });
      expect(rLateCheck.stdout).toContain("state=in-place");

      // 7. The final removal of shop is then in place too, and runs cleanly again.
      const rRemShop = runSharedScript(removeShopScript, { root: h.root, bin: h.bin });
      expect(rRemShop.ok, rRemShop.stderr).toBe(true);
      expect(existsSync(alloyDir)).toBe(false);

      // 8. An apply whose lock file vanished while it waited (a final removal ran) changes nothing.
      writeFileSync(`${h.state}/vanish`, toPosix(alloyDir));
      const rVanished = runSharedScript(blogScripts.apply, {
        root: h.root,
        bin: h.bin,
        stdin: "pgpassBlog12345678\n",
      });
      expect(rVanished.ok).toBe(false);
      expect(rVanished.stderr).toContain(
        "Grafana Alloy was removed from this server while this change waited",
      );
      expect(existsSync(`${alloyDir}/${ALLOY_CONF_DIR}`)).toBe(false);
    } finally {
      h.cleanup();
    }
  });
});
