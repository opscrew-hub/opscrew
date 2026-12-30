import { type DeployPlan, DeployPlanSchema, type Migrations } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { sitePlan, testPlan } from "../testing";
import { keptEdits } from "./kept-edits";

const DJANGO = "python manage.py migrate --noinput";
const FOUND: Migrations = {
  tool: "django",
  status: "python manage.py showmigrations --plan",
  down: "python manage.py migrate {app} {name} --noinput",
};
const OWN: Migrations = { ...FOUND, status: "python manage.py showmigrations --plan -v 0" };

/** A server plan with this release command and down migrations. */
function plan(releaseCommand?: string, migrations?: Migrations): DeployPlan {
  const base = testPlan();
  return {
    ...base,
    app: {
      ...base.app,
      ...(releaseCommand === undefined ? {} : { releaseCommand }),
      ...(migrations === undefined ? {} : { migrations }),
    },
  };
}

describe("keptEdits: app.migrations", () => {
  it("keeps the user's own and names what analyze found", () => {
    const { plan: kept, lines } = keptEdits(plan(DJANGO, FOUND), undefined, plan(DJANGO, OWN));
    expect(kept.app.migrations).toEqual(OWN);
    expect(lines).toEqual([
      "Kept app.migrations (django: `python manage.py showmigrations --plan -v 0`, `python manage.py migrate {app} {name} --noinput`) from opscrew/plan.yaml; analyze found (django: `python manage.py showmigrations --plan`, `python manage.py migrate {app} {name} --noinput`). To use it, set app.migrations to that in opscrew/plan.yaml.",
    ]);

    const none = keptEdits(plan(DJANGO), undefined, plan(DJANGO, OWN));
    expect(none.plan.app.migrations).toEqual(OWN);
    expect(none.lines.join("\n")).toContain(
      "from opscrew/plan.yaml; analyze found none. To have rollbacks undo no migrations, remove app.migrations in opscrew/plan.yaml.",
    );
  });

  it("sets what analyze found when the plan had none, and says nothing when they agree", () => {
    const set = keptEdits(plan(DJANGO, FOUND), undefined, plan(DJANGO));
    expect(set.plan.app.migrations).toEqual(FOUND);
    expect(set.lines).toEqual([
      "Set app.migrations to (django: `python manage.py showmigrations --plan`, `python manage.py migrate {app} {name} --noinput`), which analyze found; opscrew/plan.yaml had none.",
    ]);
    expect(keptEdits(plan(DJANGO, FOUND), undefined, plan(DJANGO, FOUND)).lines).toEqual([]);
  });

  it("is removed with the release command on a site without a server", () => {
    const { plan: site, lines } = keptEdits(sitePlan(), undefined, plan(DJANGO, FOUND));
    expect(site.app.releaseCommand).toBeUndefined();
    expect(site.app.migrations).toBeUndefined();
    expect(lines).toEqual([
      `Left out app.releaseCommand \`${DJANGO}\` and app.migrations from opscrew/plan.yaml: a site without a server has no image to run it in before a deploy.`,
    ]);
  });

  it("follows the plan that holds the shared parts in another environment", () => {
    const shared = plan(DJANGO, FOUND);
    const staging = { ...plan(DJANGO, OWN), environment: undefined };
    const { plan: kept, lines } = keptEdits(plan(DJANGO, FOUND), staging, shared);
    expect(kept.app.migrations).toEqual(FOUND);
    expect(lines.join("\n")).toContain(
      "Set app.migrations to (django: `python manage.py showmigrations --plan`, `python manage.py migrate {app} {name} --noinput`) as in opscrew/plan.yaml: the environments built from the same code share it",
    );
  });
});

describe("keptEdits: storage.sqlite and storage.files (#143)", () => {
  function planWithStorage(opts: {
    builder?: "own-dockerfile" | "railpack";
    sqlite?: string;
    files?: string;
    strategy?: "rolling" | "recreate";
  }): DeployPlan {
    const base = testPlan();
    const storage = {
      ...(opts.sqlite === undefined ? {} : { sqlite: { dir: opts.sqlite } }),
      ...(opts.files === undefined ? {} : { files: { dir: opts.files } }),
    };
    return {
      ...base,
      app: {
        ...base.app,
        build: {
          builder: opts.builder ?? "own-dockerfile",
          chosen: "auto",
          reason: "test",
          runtime: { language: "python", version: "3.12" },
          probe: "python",
          ...(opts.builder === "railpack" ? {} : { workdir: "/app" }),
        },
      },
      deploy: { ...base.deploy, strategy: opts.strategy ?? "rolling" },
      ...(Object.keys(storage).length > 0 ? { storage } : {}),
    };
  }

  it("keeps hand-written storage.sqlite and storage.files across re-design and switches strategy to recreate for sqlite", () => {
    const fresh = planWithStorage({ builder: "own-dockerfile", strategy: "rolling" });
    const prev = planWithStorage({
      builder: "own-dockerfile",
      sqlite: "/var/lib/app/sqlite",
      files: "/var/lib/app/assets",
      strategy: "recreate",
    });
    const { plan: kept, lines, warnings } = keptEdits(fresh, prev, prev);
    expect(kept.storage).toEqual({
      sqlite: { dir: "/var/lib/app/sqlite" },
      files: { dir: "/var/lib/app/assets" },
    });
    expect(kept.deploy.strategy).toBe("recreate");
    expect(warnings).toEqual([]);
    expect(lines).toEqual([
      "Kept storage.sqlite.dir /var/lib/app/sqlite from opscrew/plan.yaml; analyze found none. To remove it, remove storage.sqlite in opscrew/plan.yaml.",
      "Kept storage.files.dir /var/lib/app/assets from opscrew/plan.yaml; analyze found none. To remove it, remove storage.files in opscrew/plan.yaml.",
    ]);
  });

  it("keeps storage.files.snapshot, whether analyze finds the folder or not", () => {
    const withCopy = (how: "stopped") => {
      const plan = planWithStorage({ files: "uploads" });
      return { ...plan, storage: { files: { dir: "uploads", snapshot: how } } };
    };
    const prev = withCopy("stopped");
    const line =
      "Kept storage.files.snapshot stopped from opscrew/plan.yaml: it says how a snapshot copies uploads. For the default, remove it in opscrew/plan.yaml.";
    const found = keptEdits(planWithStorage({ files: "uploads" }), prev, prev);
    expect(found.plan.storage).toEqual({ files: { dir: "uploads", snapshot: "stopped" } });
    expect(found.lines).toEqual([line]);
    const gone = keptEdits(planWithStorage({}), prev, prev);
    expect(gone.plan.storage).toEqual({ files: { dir: "uploads", snapshot: "stopped" } });
    expect(gone.lines).toContain(line);
    // Another folder than the detected one, whose snapshot stays as the plan has it: said too.
    const moved = keptEdits(planWithStorage({ files: "public/media" }), prev, prev);
    expect(moved.plan.storage).toEqual({ files: { dir: "uploads", snapshot: "stopped" } });
    expect(moved.lines).toContain(line);
    // The design says it itself, from opscrew/declared.yaml.
    expect(keptEdits(withCopy("stopped"), prev, prev).lines).toEqual([]);
  });

  describe("how a snapshot copies a folder, in an environment that shares prod's branch", () => {
    type How = "live" | "stopped" | "none";
    const withCopy = (how?: How, target?: DeployPlan["target"], environment?: "staging") => {
      const plan = planWithStorage({ files: "uploads" });
      const copy = how === undefined ? {} : { snapshot: how };
      return {
        ...plan,
        ...(target === undefined ? {} : { target }),
        ...(environment === undefined
          ? {}
          : { environment: { name: environment } as DeployPlan["environment"] }),
        storage: {
          files: { dir: "uploads", ...copy },
          volumes: [{ name: "mail", dir: "mail", ...copy }],
        },
      } as DeployPlan;
    };
    const portainer = { provider: "portainer" } as DeployPlan["target"];
    const copies = ({ storage }: DeployPlan) => [
      storage?.files?.snapshot,
      storage?.volumes?.[0]?.snapshot,
    ];

    it("keeps the environment's own choice, not prod's", () => {
      const own = withCopy("stopped", undefined, "staging");
      const { plan, lines } = keptEdits(
        withCopy(undefined, undefined, "staging"),
        own,
        withCopy("live"),
      );
      expect(copies(plan)).toEqual(["stopped", "stopped"]);
      expect(lines.join("\n")).not.toContain("snapshot live");
    });

    it("takes prod's when the environment has none", () => {
      const { plan } = keptEdits(
        withCopy(undefined, undefined, "staging"),
        undefined,
        withCopy("none"),
      );
      expect(copies(plan)).toEqual(["none", "none"]);
    });

    it("never takes stopped into a Portainer, and says what the copy is like there", () => {
      const fresh = withCopy(undefined, portainer, "staging");
      const { plan, warnings } = keptEdits(fresh, undefined, withCopy("stopped"));
      expect(copies(plan)).toEqual([undefined, undefined]);
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toBe(
        "Left out storage.files.snapshot stopped from opscrew/plan.yaml: OpsCrew can't stop the app for a copy in a Portainer. A snapshot there copies uploads while the app runs, and a database in it may not open again after a restore. To choose that yourself, set storage.files.snapshot to live in opscrew/environments/staging/plan.yaml, or to none and back the folder up yourself.",
      );
      const own = withCopy("live", portainer, "staging");
      const chosen = keptEdits(fresh, own, withCopy("stopped"));
      expect(copies(chosen.plan)).toEqual(["live", "live"]);
      expect(chosen.warnings).toEqual([]);
    });

    it("keeps a volume's choice from the plan when the declaration has the volume without one", () => {
      const prev = withCopy("stopped");
      expect(copies(keptEdits(withCopy(), prev, prev).plan)).toEqual(["stopped", "stopped"]);
    });
  });

  it("emits a warning when a kept storage folder differs from what analyze/Dockerfile now says", () => {
    const fresh = planWithStorage({
      builder: "own-dockerfile",
      sqlite: "/var/lib/app/sqlite-v2",
      files: "/var/lib/app/assets-v2",
      strategy: "recreate",
    });
    const prev = planWithStorage({
      builder: "own-dockerfile",
      sqlite: "/var/lib/app/sqlite",
      files: "/var/lib/app/assets",
      strategy: "recreate",
    });
    const { plan: kept, lines, warnings } = keptEdits(fresh, prev, prev);
    expect(kept.storage).toEqual({
      sqlite: { dir: "/var/lib/app/sqlite" },
      files: { dir: "/var/lib/app/assets" },
    });
    expect(lines).toEqual([]);
    expect(warnings).toEqual([
      "Kept storage.sqlite.dir /var/lib/app/sqlite from opscrew/plan.yaml, but analyze now found /var/lib/app/sqlite-v2: if the app writes to /var/lib/app/sqlite-v2 instead of /var/lib/app/sqlite, new deploys will not keep that data. To use /var/lib/app/sqlite-v2, set storage.sqlite.dir to /var/lib/app/sqlite-v2 in opscrew/plan.yaml (and move any existing data into it).",
      "Kept storage.files.dir /var/lib/app/assets from opscrew/plan.yaml, but analyze now found /var/lib/app/assets-v2: if the app writes to /var/lib/app/assets-v2 instead of /var/lib/app/assets, new deploys will not keep that data. To use /var/lib/app/assets-v2, set storage.files.dir to /var/lib/app/assets-v2 in opscrew/plan.yaml (and move any existing data into it).",
    ]);
  });

  it("drops storage on a serverless target with a clear reason", () => {
    const prev = planWithStorage({
      builder: "own-dockerfile",
      sqlite: "/var/lib/app/sqlite",
      files: "uploads",
      strategy: "recreate",
    });
    const { plan: kept, lines } = keptEdits(sitePlan(), undefined, prev);
    expect(kept.storage).toBeUndefined();
    expect(lines).toContain(
      "Left out storage.sqlite.dir /var/lib/app/sqlite from opscrew/plan.yaml: a site without a server has no persistent volumes.",
    );
    expect(lines).toContain(
      "Left out storage.files.dir uploads from opscrew/plan.yaml: a site without a server has no persistent volumes.",
    );
  });

  it("drops an absolute storage folder with a reason when the builder is no longer own-dockerfile", () => {
    const fresh = planWithStorage({ builder: "railpack" });
    const prev = planWithStorage({
      builder: "own-dockerfile",
      sqlite: "/var/lib/app/sqlite",
      files: "uploads",
      strategy: "recreate",
    });
    const { plan: kept, lines } = keptEdits(fresh, prev, prev);
    expect(kept.storage).toEqual({ files: { dir: "uploads" } });
    expect(kept.deploy.strategy).toBe("rolling");
    expect(lines).toContain(
      'Left out storage.sqlite.dir /var/lib/app/sqlite from opscrew/plan.yaml: an absolute folder in the image applies only with your own Dockerfile (app.build.builder "own-dockerfile").',
    );
    expect(lines).toContain(
      "Kept storage.files.dir uploads from opscrew/plan.yaml; analyze found none. To remove it, remove storage.files in opscrew/plan.yaml.",
    );
  });
});

describe("keptEdits: app.publicPorts (067, FR-6705)", () => {
  it("keeps app.publicPorts on server targets with recreate and drops them on serverless targets", () => {
    const fresh = plan(DJANGO);
    const prev = DeployPlanSchema.parse({
      ...fresh,
      app: {
        ...fresh.app,
        publicPorts: [
          { port: 25, protocol: "tcp", purpose: "SMTP" },
          { port: 27015, protocol: "udp" },
        ],
      },
      deploy: { ...fresh.deploy, strategy: "recreate" },
    });

    const kept = keptEdits(fresh, prev, prev);
    expect(kept.plan.app.publicPorts).toEqual(prev.app.publicPorts);
    expect(kept.plan.deploy.strategy).toBe("recreate");
    expect(
      kept.lines.some((line) => line.includes("Kept app.publicPorts (25/tcp, 27015/udp)")),
    ).toBe(true);

    const onSite = keptEdits(sitePlan(), undefined, prev);
    expect(onSite.plan.app.publicPorts).toBeUndefined();
    expect(
      onSite.lines.some((line) => line.includes("Left out app.publicPorts (25/tcp, 27015/udp)")),
    ).toBe(true);
  });
});

describe("keptEdits: adminPorts (feature 120)", () => {
  const pages = [
    { name: "dashboard", port: 8080 },
    { name: "metrics", port: 9090 },
  ];

  /** A server plan with the pages. */
  function withPages(): DeployPlan {
    const base = plan();
    return {
      ...base,
      adminPorts: pages,
      deploy: { ...base.deploy, strategy: "recreate" },
    };
  }

  it("keeps the environment's own pages, says so, and stops the old copy first", () => {
    const { plan: kept, lines } = keptEdits(plan(), withPages(), undefined);
    expect(kept.adminPorts).toEqual(pages);
    expect(kept.deploy).toMatchObject({
      strategy: "recreate",
      reason: expect.stringContaining("the app's admin page holds its port"),
    });
    expect(lines).toEqual([
      "Kept adminPorts (dashboard on TCP port 8080, metrics on TCP port 9090) from opscrew/plan.yaml. To remove a page, remove it from adminPorts in opscrew/plan.yaml.",
    ]);
  });

  it("keeps public admin page settings (hostname and gate) across re-designs (wave 2)", () => {
    const publicPages = [
      {
        name: "dashboard",
        port: 8080,
        public: {
          hostname: "admin.example.com",
          cloudflareAccess: { allowedEmails: ["ops@example.com"] },
        },
      },
    ];
    const base = plan();
    const own: DeployPlan = {
      ...base,
      adminPorts: publicPages,
      deploy: { ...base.deploy, strategy: "recreate" },
    };
    const { plan: kept } = keptEdits(plan(), own, undefined);
    expect(kept.adminPorts).toEqual(publicPages);
  });

  it("leaves the deploy strategy as it was for a companion's page", () => {
    const own = {
      ...withPages(),
      adminPorts: [{ name: "dashboard", port: 8080, companion: "panel" }],
    };
    expect(keptEdits(plan(), own, undefined).plan.deploy).toEqual(plan().deploy);
  });

  it("never takes another environment's pages, and adds nothing without one", () => {
    const { plan: kept, lines } = keptEdits(plan(), plan(), withPages());
    expect(kept.adminPorts).toBeUndefined();
    expect(lines.join("\n")).not.toContain("adminPorts");
    expect("adminPorts" in kept).toBe(false);
  });

  it("leaves them out, and says so, where the target has no server", () => {
    const { plan: site, lines } = keptEdits(sitePlan(), withPages(), undefined);
    expect(site.adminPorts).toBeUndefined();
    expect(lines).toContain(
      "Left out adminPorts (dashboard on TCP port 8080, metrics on TCP port 9090) from opscrew/plan.yaml: an admin page opens only over the private network of a server OpsCrew creates or your own server.",
    );
  });
});

describe("keptEdits: storage.volumes (069, FR-6905)", () => {
  const volumes = [
    { name: "vmail", dir: "/var/vmail", purpose: "Mailboxes" },
    { name: "exports", dir: "exports" },
  ];

  function planWithBuilder(
    builder: "own-dockerfile" | "railpack",
    withVolumes = false,
  ): DeployPlan {
    const base = testPlan();
    return {
      ...base,
      app: {
        ...base.app,
        build: {
          builder,
          chosen: "auto",
          reason: "test",
          runtime: { language: "python", version: "3.12" },
          probe: "python",
          ...(builder === "own-dockerfile" ? { workdir: "/app" } : {}),
        },
      },
      deploy: { ...base.deploy, strategy: "rolling" },
      ...(withVolumes ? { storage: { volumes } } : {}),
    };
  }

  it("keeps hand-written storage.volumes across re-design without forcing recreate strategy", () => {
    const fresh = planWithBuilder("own-dockerfile", false);
    const prev = planWithBuilder("own-dockerfile", true);
    const { plan: kept, lines, warnings } = keptEdits(fresh, prev, prev);
    expect(kept.storage).toEqual({ volumes });
    expect(kept.deploy.strategy).toBe("rolling");
    expect(warnings).toEqual([]);
    expect(lines).toContain(
      "Kept storage.volumes (vmail (/var/vmail), exports (exports)) from opscrew/plan.yaml. To remove them, remove storage.volumes in opscrew/plan.yaml.",
    );
  });

  it("drops absolute volume entries when builder switches away from own-dockerfile and keeps relative ones", () => {
    const fresh = planWithBuilder("railpack", false);
    const prev = planWithBuilder("own-dockerfile", true);
    const { plan: kept, lines } = keptEdits(fresh, prev, prev);
    expect(kept.storage).toEqual({ volumes: [{ name: "exports", dir: "exports" }] });
    expect(lines).toContain(
      'Left out storage.volumes.vmail (/var/vmail) from opscrew/plan.yaml: an absolute folder in the image applies only with your own Dockerfile (app.build.builder "own-dockerfile").',
    );
    expect(lines).toContain(
      "Kept storage.volumes (exports (exports)) from opscrew/plan.yaml. To remove them, remove storage.volumes in opscrew/plan.yaml.",
    );
  });

  it("drops storage.volumes on serverless and hosting targets with clear notes", () => {
    const prev = planWithBuilder("own-dockerfile", true);
    const onSite = keptEdits(sitePlan(), undefined, prev);
    expect(onSite.plan.storage).toBeUndefined();
    expect(onSite.lines).toContain(
      "Left out storage.volumes (vmail (/var/vmail), exports (exports)) from opscrew/plan.yaml: a site without a server has no persistent volumes.",
    );

    const hostingFresh = DeployPlanSchema.parse({
      ...testPlan(),
      services: [],
      processes: { workers: [], cron: [] },
      dns: { provider: "none", domain: "shop.example.com", proxied: false, www: false },
      target: { provider: "hosting", panel: "cpanel", app: "php", webRoot: "public" },
    });
    const onHosting = keptEdits(hostingFresh, undefined, prev);
    expect(onHosting.plan.storage).toBeUndefined();
    expect(onHosting.lines).toContain(
      "Left out storage.volumes (vmail (/var/vmail), exports (exports)) from opscrew/plan.yaml: a hosting account has no container volumes.",
    );
  });
});

describe("keptEdits: companions (070, FR-7006)", () => {
  const companion = {
    name: "postfix",
    image: {
      repository: "mailcow/postfix",
      tag: "1.76",
      digest: `sha256:${"a".repeat(64)}`,
    },
    memoryMb: 256,
    enabled: true,
    readOnlyRoot: false,
    publicPorts: [{ port: 25, protocol: "tcp" as const, purpose: "SMTP" }],
  };

  it("keeps hand-written companions across re-design, forces recreate for companion publicPorts, and drops on site/hosting", () => {
    const prev = DeployPlanSchema.parse({
      ...testPlan(),
      deploy: { ...testPlan().deploy, strategy: "recreate" },
      companions: [companion],
    });
    expect(keptEdits(testPlan(), prev, prev).plan.app).not.toHaveProperty("dependsOn");
    const needs = DeployPlanSchema.parse({ ...prev, app: { ...prev.app, dependsOn: ["postfix"] } });
    const kept = keptEdits(testPlan(), needs, needs);
    expect(kept.plan.app.dependsOn).toEqual(["postfix"]);
    expect(kept.lines).toContain(
      "Kept app.dependsOn (postfix) from opscrew/plan.yaml. To remove it, remove app.dependsOn in opscrew/plan.yaml.",
    );
    expect(kept.plan.companions).toHaveLength(1);
    expect(kept.plan.deploy.strategy).toBe("recreate");
    expect(kept.lines).toContain(
      "Kept companions (postfix) from opscrew/plan.yaml. To remove them, remove companions in opscrew/plan.yaml.",
    );

    const onSite = keptEdits(sitePlan(), undefined, needs);
    expect(onSite.plan.companions).toBeUndefined();
    expect(onSite.plan.app).not.toHaveProperty("dependsOn");
    expect(onSite.lines).toContain(
      "Left out companions (postfix) from opscrew/plan.yaml: a site without a server has no companion containers.",
    );
  });
});

describe("keptEdits: app.port", () => {
  const at = (port: number): DeployPlan => ({ ...plan(), app: { ...plan().app, port } });

  it("keeps the plan's, and names another one only when analyze found it (#629)", () => {
    const found = keptEdits(at(3000), at(8080), at(8080));
    expect(found.plan.app.port).toBe(8080);
    expect(found.lines).toEqual([
      "Kept app.port 8080 from opscrew/plan.yaml; analyze found 3000. To use it, set app.port to 3000 in opscrew/plan.yaml.",
    ]);
    const guessed = keptEdits(at(3000), at(8080), at(8080), { portFound: false });
    expect(guessed.plan.app.port).toBe(8080);
    expect(guessed.lines).toEqual([]);
  });
});

describe("keptEdits: app.streaming", () => {
  it("keeps it from the previous plan and says so", () => {
    const base = testPlan();
    const prev = DeployPlanSchema.parse({ ...base, app: { ...base.app, streaming: true } });
    const { plan, lines } = keptEdits(testPlan(), prev, prev);
    expect(plan.app.streaming).toBe(true);
    expect(lines).toContain(
      "Kept app.streaming from opscrew/plan.yaml: the app's answers never end, so nothing may be in front of it. If they do end, remove app.streaming in opscrew/plan.yaml.",
    );
  });
});

describe("keptEdits: app.single (#623)", () => {
  it("keeps app.single from the previous plan and forces recreate", () => {
    const base = testPlan();
    const prev = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, single: true },
      deploy: { ...base.deploy, strategy: "recreate" },
    });
    const fresh = testPlan();
    expect(fresh.deploy.strategy).toBe("rolling");
    const { plan, lines } = keptEdits(fresh, prev, prev);
    expect(plan.app.single).toBe(true);
    expect(plan.deploy.strategy).toBe("recreate");
    expect(plan.deploy.reason).toContain("app.single");
    expect(lines).toContain(
      "Kept app.single from opscrew/plan.yaml: the app's web process never runs twice. To let it, remove app.single in opscrew/plan.yaml.",
    );
  });

  it("does not copy app.single onto an app without a web process", () => {
    const base = testPlan();
    const prev = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, single: true },
      deploy: { ...base.deploy, strategy: "recreate" },
    });
    const { port: _p, healthPath: _h, ...appNoWeb } = base.app;
    const noWeb = DeployPlanSchema.parse({
      ...base,
      app: { ...appNoWeb, healthCheck: { kind: "process" } },
      deploy: { ...base.deploy, strategy: "recreate" },
      dns: { provider: "none", proxied: false },
      processes: { workers: [], cron: [] },
    });
    const { plan } = keptEdits(noWeb, prev, prev);
    expect(plan.app.single).toBeUndefined();
    expect(plan.app.healthCheck).toEqual({ kind: "process" });

    // LinuxGSM's check and its time are the user's as well (#650).
    const linuxgsm = (installSeconds?: number) =>
      DeployPlanSchema.parse({
        ...noWeb,
        app: {
          ...noWeb.app,
          build: {
            ...{ builder: "own-dockerfile", chosen: "user", reason: "LinuxGSM", probe: "none" },
            runtime: { language: "other" },
          },
          healthCheck: { kind: "linuxgsm", ...(installSeconds ? { installSeconds } : {}) },
        },
      });
    const kept = keptEdits(linuxgsm(), linuxgsm(3600), linuxgsm(3600));
    expect(kept.plan.app.healthCheck).toEqual({ kind: "linuxgsm", installSeconds: 3600 });
  });

  it("keeps Swarm app.publicPorts and publishMode: ingress on Own Swarm and Portainer Swarm without forcing recreate (B4)", () => {
    const base = testPlan();
    const ownSwarmTarget = {
      provider: "own" as const,
      mode: "vps-compose" as const,
      arch: "amd64" as const,
      access: "public" as const,
      swarm: true as const,
    };
    const portainerSwarmTarget = {
      provider: "portainer" as const,
      mode: "portainer-stack" as const,
      environmentId: 2,
      arch: "amd64" as const,
      redeploy: "updater" as const,
      web: { mode: "caddy" as const },
      swarm: true as const,
    };
    const zeroCost = {
      monthly: { amount: 0, currency: "EUR" as const },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static" as const,
      asOf: "2026-12-06T10:00:00.000Z",
    };

    for (const target of [ownSwarmTarget, portainerSwarmTarget]) {
      const fresh = DeployPlanSchema.parse({
        ...base,
        cost: zeroCost,
        target,
        dns: {
          provider: "cloudflare",
          domain: "shop.example.com",
          zone: "example.com",
          proxied: false,
        },
        app: { ...base.app, replicas: 3 },
        deploy: { ...base.deploy, strategy: "rolling" },
      });
      const prev = DeployPlanSchema.parse({
        ...fresh,
        app: {
          ...fresh.app,
          publicPorts: [{ port: 9000, protocol: "tcp", publishMode: "ingress" }],
        },
      });
      // Re-designing with fresh lacking publicPorts keeps prev's ingress ports & rolling strategy.
      const { plan, lines } = keptEdits(fresh, prev, prev);
      expect(plan.app.publicPorts).toEqual([
        { port: 9000, protocol: "tcp", publishMode: "ingress" },
      ]);
      expect(plan.deploy.strategy).toBe("rolling");
      expect(lines.some((line) => line.includes("Kept app.publicPorts"))).toBe(true);

      // Re-designing when fresh has the same port without publishMode (default host) still keeps prev's publishMode: "ingress".
      const freshHost = DeployPlanSchema.parse({
        ...fresh,
        app: {
          ...fresh.app,
          replicas: 1,
          publicPorts: [{ port: 9000, protocol: "tcp" }],
        },
      });
      const keptMode = keptEdits(freshHost, prev, prev);
      expect(keptMode.plan.app.publicPorts).toEqual([
        { port: 9000, protocol: "tcp", publishMode: "ingress" },
      ]);
    }
  });

  it("keeps scaling.swarmAutoscale across design on Swarm targets and drops it on non-Swarm targets (L4)", () => {
    const swarmAutoscale = {
      app: "shop",
      environment: "prod",
      billing: "kept" as const,
      monthlyBudgetCap: { amount: 50, currency: "EUR" as const },
      web: {
        minCopies: 2,
        maxCopies: 5,
        triggers: [{ metric: "cpu_percent" as const, scaleOutAbove: 75, scaleInBelow: 30 }],
        allowScaleInRemoval: true,
      },
    };
    const swarmFresh = DeployPlanSchema.parse({
      ...testPlan(),
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        swarm: true,
      },
    });
    const swarmPrev = DeployPlanSchema.parse({
      ...swarmFresh,
      scaling: { swarmAutoscale },
    });
    const kept = keptEdits(swarmFresh, swarmPrev, swarmPrev);
    expect(kept.plan.scaling?.swarmAutoscale).toEqual(swarmPrev.scaling?.swarmAutoscale);
    expect(kept.lines.some((line) => line.includes("Kept scaling.swarmAutoscale"))).toBe(true);

    const nonSwarmFresh = testPlan();
    const dropped = keptEdits(nonSwarmFresh, swarmPrev, swarmPrev);
    expect(dropped.plan.scaling?.swarmAutoscale).toBeUndefined();
    expect(dropped.lines.some((line) => line.includes("Left out scaling.swarmAutoscale"))).toBe(
      true,
    );
  });
});
