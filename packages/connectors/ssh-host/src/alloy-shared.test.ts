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
import {
  ALLOY_APPS_DIR,
  ALLOY_CONF_DIR,
  ALLOY_NEEDS_FILE,
  ALLOY_SERVER_CONFIG,
  ALLOY_SHARED_VERSION_FILE,
  alloyOwners,
  type HostFacts,
  inspectHost,
  planAddon,
  planTeardown,
  renderAlloyNeedsEnv,
  type SharedAlloyMeta,
} from "./index";
import { parseMonitoring } from "./parse";
import { stepScripts } from "./steps";

const SERVER_CFG = 'prometheus.exporter.unix "host" {}\n';
const CADDYFILE = "http:// {\n  respond 403\n}\n";
const SHOP_CFG = 'prometheus.scrape "shop_host" {}\n';
const BLOG_CFG = 'prometheus.scrape "blog_host" {}\n';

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

  it("parses shared Alloy inspection output with per-app files, destinations, and Postgres hosts", () => {
    const hServer = sha256Hex(SERVER_CFG);
    const hCaddy = sha256Hex(CADDYFILE);
    const hShop = sha256Hex(SHOP_CFG);
    const hBlog = sha256Hex(BLOG_CFG);
    const parsed = parseMonitoring(
      [
        "alloyshared 1",
        `alloyfile ${ALLOY_SERVER_CONFIG} ${hServer}`,
        `alloyfile Caddyfile ${hCaddy}`,
        "alloyapp shop grafanaCloud monitoring",
        `alloyappfile shop app-shop.alloy ${hShop}`,
        "alloyapppg shop db",
        "alloyapp blog monitoring",
        `alloyappfile blog app-blog.alloy ${hBlog}`,
      ].join("\n"),
    );

    expect(parsed.alloy).toEqual({
      shared: true,
      sharedVersion: 1,
      destinations: ["grafanaCloud", "monitoring"],
      files: { [ALLOY_SERVER_CONFIG]: hServer, Caddyfile: hCaddy },
      apps: {
        shop: {
          destinations: ["grafanaCloud", "monitoring"],
          files: { "app-shop.alloy": hShop },
          postgresHost: "db",
        },
        blog: {
          destinations: ["monitoring"],
          files: { "app-blog.alloy": hBlog },
        },
      },
    });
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
          files: {
            [ALLOY_SERVER_CONFIG]: SERVER_CFG,
            "app-blog.alloy": BLOG_CFG,
            Caddyfile: CADDYFILE,
          },
          server: "app",
          destinations: ["monitoring"],
          shared: BLOG_SHARED,
        },
      }),
    ).toThrow(/single-app layout for "shop"/);
  });

  it("allows a second app to join shared Alloy, detects idempotency, and plans partial vs final removal", async () => {
    const shopNeeds = renderAlloyNeedsEnv({
      alloyVersion: SHOP_SHARED.alloyVersion,
      alloyImage: SHOP_SHARED.image,
      proxyImage: SHOP_SHARED.proxyImage,
      alloyMb: SHOP_SHARED.alloyMb,
      proxyMb: SHOP_SHARED.proxyMb,
      networks: SHOP_SHARED.networks,
    });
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
        },
        apps: {
          shop: {
            destinations: ["monitoring"],
            files: {
              "app-shop.alloy": sha256Hex(SHOP_CFG),
              [ALLOY_NEEDS_FILE]: sha256Hex(shopNeeds),
            },
            postgresHost: "db",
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
        files: {
          [ALLOY_SERVER_CONFIG]: SERVER_CFG,
          "app-shop.alloy": SHOP_CFG,
          Caddyfile: CADDYFILE,
        },
        server: "app",
        destinations: ["monitoring"],
        postgresHost: "db",
        shared: SHOP_SHARED,
      },
    });
    expect(shopPlan.steps[0]?.state).toBe("in-place");

    // App 2 ("blog") joins without refusal!
    const blogPlan = planAddon("alloy", {
      app: "blog",
      runAs: "root",
      facts: sharedFacts,
      enable: {
        files: {
          [ALLOY_SERVER_CONFIG]: SERVER_CFG,
          "app-blog.alloy": BLOG_CFG,
          Caddyfile: CADDYFILE,
        },
        server: "app",
        destinations: ["monitoring"],
        postgresHost: "db",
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
});

describe("072: POSIX sh execution of shared Alloy scripts", () => {
  function toPosix(p: string): string {
    return p.replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`);
  }

  function runSharedScript(
    script: string,
    opts: { root: string; bin: string; stdin?: string },
  ): { ok: boolean; stdout: string; stderr: string } {
    // Rewrite absolute /srv/opscrew and /srv/apps paths into temp root for isolated offline test.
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
      "install",
      'while [ "$#" -gt 0 ]; do case "$1" in -d) shift ;; -m) shift 2 ;; *) mkdir -p "$1"; shift ;; esac; done',
    );
    shim(
      "docker",
      `S=${toPosix(state)}
if [ "$1" = "run" ]; then
  echo "$*" >> "$S/validate.log"
  if [ -f "$S/fail-validate" ]; then exit 1; fi
  exit 0
fi
if [ "$1" = "compose" ]; then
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

  it("installs two apps, refuses a bad config via alloy validate without touching live files, respects version stamps, and removes cleanly", async () => {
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
          files: {
            [ALLOY_SERVER_CONFIG]: SERVER_CFG,
            "app-shop.alloy": SHOP_CFG,
            Caddyfile: CADDYFILE,
          },
          server: "app",
          destinations: ["grafanaCloud", "monitoring"],
          postgresHost: "db",
          shared: SHOP_SHARED,
        },
      });
      const shopScripts = stepScripts(shopPlan, shopPlan.steps[0]!);
      const r1 = runSharedScript(shopScripts.apply, {
        root: h.root,
        bin: h.bin,
        stdin: "glc_token_shop\npgpassShop12345678\n",
      });
      expect(r1.ok, r1.stderr).toBe(true);
      const alloyDir = `${h.root}/srv/opscrew/addons/alloy`;
      expect(readFileSync(`${alloyDir}/${ALLOY_CONF_DIR}/app-shop.alloy`, "utf8")).toBe(SHOP_CFG);
      expect(
        readFileSync(`${alloyDir}/${ALLOY_APPS_DIR}/shop/grafana_cloud_credential`, "utf8"),
      ).toBe("glc_token_shop");
      expect(readFileSync(`${alloyDir}/compose.yaml`, "utf8")).toContain("shop_internal");
      expect(readFileSync(`${h.state}/validate.log`, "utf8")).toContain(
        "validate /etc/alloy/conf.d",
      );

      // 2. App B ("blog") fails alloy validate -> live conf.d and compose.yaml stay untouched!
      writeFileSync(`${h.state}/fail-validate`, "1");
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
          files: {
            [ALLOY_SERVER_CONFIG]: SERVER_CFG,
            "app-blog.alloy": BLOG_CFG,
            Caddyfile: CADDYFILE,
          },
          server: "app",
          destinations: ["monitoring"],
          postgresHost: "db",
          shared: BLOG_SHARED,
        },
      });
      const blogScripts = stepScripts(blogPlan, blogPlan.steps[0]!);
      const rFail = runSharedScript(blogScripts.apply, {
        root: h.root,
        bin: h.bin,
        stdin: "pgpassBlog12345678\n",
      });
      expect(rFail.ok).toBe(false);
      expect(rFail.stderr).toContain("alloy validate failed");
      expect(existsSync(`${alloyDir}/${ALLOY_CONF_DIR}/app-blog.alloy`)).toBe(false);
      expect(readFileSync(`${alloyDir}/${ALLOY_CONF_DIR}/app-shop.alloy`, "utf8")).toBe(SHOP_CFG);

      // 3. Newer version stamp (2) on 00-server.alloy is preserved when blog (version 1) joins.
      rmSync(`${h.state}/fail-validate`);
      writeFileSync(`${alloyDir}/${ALLOY_SHARED_VERSION_FILE}`, "2\n");
      writeFileSync(`${alloyDir}/${ALLOY_CONF_DIR}/${ALLOY_SERVER_CONFIG}`, "// newer v2 server\n");
      const r2 = runSharedScript(blogScripts.apply, {
        root: h.root,
        bin: h.bin,
        stdin: "pgpassBlog12345678\n",
      });
      expect(r2.ok, r2.stderr).toBe(true);
      expect(readFileSync(`${alloyDir}/${ALLOY_CONF_DIR}/${ALLOY_SERVER_CONFIG}`, "utf8")).toBe(
        "// newer v2 server\n",
      );
      expect(readFileSync(`${alloyDir}/${ALLOY_CONF_DIR}/app-blog.alloy`, "utf8")).toBe(BLOG_CFG);
      // Assembled compose.yaml unions both apps' networks, max memory (256m/48m), and newer image (v1.22.0).
      const compose = readFileSync(`${alloyDir}/compose.yaml`, "utf8");
      expect(compose).toContain("v1.22.0");
      expect(compose).toContain("mem_limit: 256m");
      expect(compose).toContain("mem_limit: 48m");
      expect(compose).toContain("shop_internal");
      expect(compose).toContain("blog_internal");
      expect(compose).toContain("opscrew-edge");

      // 4. Partial removal of blog keeps shop running and drops blog_internal from compose.yaml.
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
            sharedVersion: 2,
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
      const rRemBlog = runSharedScript(stepScripts(removeBlog, removeBlog.steps[0]!).apply, {
        root: h.root,
        bin: h.bin,
      });
      expect(rRemBlog.ok, rRemBlog.stderr).toBe(true);
      expect(existsSync(`${alloyDir}/${ALLOY_CONF_DIR}/app-blog.alloy`)).toBe(false);
      expect(existsSync(`${alloyDir}/${ALLOY_APPS_DIR}/blog`)).toBe(false);
      expect(existsSync(`${alloyDir}/${ALLOY_CONF_DIR}/app-shop.alloy`)).toBe(true);
      const afterPartial = readFileSync(`${alloyDir}/compose.yaml`, "utf8");
      expect(afterPartial).toContain("shop_internal");
      expect(afterPartial).not.toContain("blog_internal");
      expect(afterPartial).toContain("v1.21.3");

      // 5. Final removal of shop tears down the whole shared Alloy folder.
      const removeShop = planAddon("alloy", {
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
            sharedVersion: 2,
            destinations: ["grafanaCloud", "monitoring"],
            files: {},
            apps: { shop: { destinations: ["grafanaCloud", "monitoring"], files: {} } },
          },
        }),
        disable: {},
      });
      const rRemShop = runSharedScript(stepScripts(removeShop, removeShop.steps[0]!).apply, {
        root: h.root,
        bin: h.bin,
      });
      expect(rRemShop.ok, rRemShop.stderr).toBe(true);
      expect(existsSync(alloyDir)).toBe(false);
    } finally {
      h.cleanup();
    }
  });
});
