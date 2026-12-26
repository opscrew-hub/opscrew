import { createHash } from "node:crypto";
import { rmSync, symlinkSync } from "node:fs";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { deployApp, FakeHost, type OsPreset } from "./__fixtures__/fake-host";
import { desiredFor, planFor, provision } from "./__fixtures__/helpers";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import {
  dockerFirewall,
  INSPECT_SECTIONS,
  inspectHost,
  inspectScript,
  networkInspectScript,
  RUNTIME_FILES_SNIPPET,
  SYSCTL_SNIPPET,
  sectionsScript,
} from "./inspect";
import { LINUXGSM_UNIT_HEADER } from "./linuxgsm";
import {
  parseAddons,
  parseAppRecords,
  parseDirs,
  parseGameData,
  parseLinuxGsmInstalls,
  parseLinuxGsmUsers,
  parseRuntimeFiles,
  parseSysctl,
  splitSections,
} from "./parse";
import { planHost } from "./plan";
import { appRecord } from "./steps";

const appRecordFor = (app: string) =>
  appRecord({
    app,
    projectId: `${app}-1`,
    access: "public",
    hostnames: [],
    services: ["web"],
    memoryMb: 512,
    deployKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE opscrew-deploy",
  });

const SUPPORTED: OsPreset[] = [
  "ubuntu-22.04",
  "ubuntu-24.04",
  "ubuntu-26.04",
  "debian-12",
  "debian-13",
];

describe("inspectHost", () => {
  for (const os of SUPPORTED) {
    for (const arch of ["amd64", "arm64"] as const) {
      it(`reads a fresh ${os} ${arch} server and plans every step as a change`, async () => {
        const fake = new FakeHost({ os, arch });
        const facts = await inspectHost(fake);
        expect(facts.os.id).toBe(os.split("-")[0]);
        expect(facts.os.versionId).toBe(os.split("-")[1]);
        expect(facts.arch).toBe(arch);
        expect(facts.privilege).toBe("root");
        expect(facts.sshd?.ports).toEqual([22]);
        expect(facts.docker.kind).toBe("absent");
        const plan = planHost(facts, desiredFor(fake), "opscrew provision");
        expect(plan.findings).toEqual([]);
        expect(plan.steps.map((step) => [step.id, step.state])).toEqual([
          ["docker", "change"],
          ["docker-daemon", "change"],
          ["deploy-user", "change"],
          ["deploy-key", "change"],
          ["sshd", "change"],
          ["ufw", "change"],
          ["fail2ban", "change"],
          ["unattended-upgrades", "change"],
          ["runtime-dirs", "change"],
          ["app-dirs", "change"],
          ["app-record", "change"],
        ]);
        expect(plan.steps[0]?.params).toEqual({ distro: os.split("-")[0], action: "install" });
      });
    }
  }

  it("runs only read-only commands: the privilege probe and the inspection scripts", async () => {
    const fake = new FakeHost({ login: "admin", sudo: "nopasswd" });
    await inspectHost(fake);
    expect(fake.names()).toEqual(["privilege", "inspect", "network.inspect"]);
    // The inspections run as root through sudo -n; the probe runs as the login.
    expect(fake.calls.map((call) => call.sudo)).toEqual([false, true, true]);
  });

  it.each([
    ["inspection", inspectScript()],
    ["private networks' inspection", networkInspectScript()],
  ])("the %s uses no command that changes the server", (_, script) => {
    const mutating = [
      /\bapt(-get)?\s+(install|remove|purge|update)/,
      /\b(useradd|usermod|userdel|groupadd|chown|chmod|mkdir|install\s+-|rm\s|mv\s|cp\s|tee\s|touch\s)/,
      /\bsystemctl\s+(start|stop|restart|reload|enable|disable|try-reload)/,
      /\bufw\s+(allow|deny|enable|disable|delete|default|--force)/,
      /\bsystemd-run\b/,
      /\bdocker\s+(run|rm|compose\s+(up|down)|stop|volume\s+rm)/,
      /\bsed\s+-i/,
    ];
    for (const pattern of mutating) expect(script).not.toMatch(pattern);
    // Output goes only to stdout and /dev/null.
    expect(script.match(/>\s*(\S+)/g)?.filter((r) => !/\/dev\/null|&2|&1/.test(r)) ?? []).toEqual(
      [],
    );
  });

  it("says SSH failed, not that the shell is missing, when the connection drops", async () => {
    const dropped = {
      host: "203.0.113.10",
      run: async () => ({
        exitCode: 255,
        stdout: "",
        stderr: "ssh: connect to host 203.0.113.10 port 22: Connection timed out",
      }),
    };
    const failed = await inspectHost(dropped).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toBe(
      "OpsCrew could not reach the server over SSH to read its state.",
    );
    expect((failed as { hint?: string }).hint).toBe(
      "Check that the server is reachable over SSH with your key, then try again.",
    );
  });

  it("reports the server's own addresses, without container bridges", async () => {
    const fake = new FakeHost();
    const facts = await inspectHost(fake);
    expect(facts.addresses).toEqual([
      { interface: "eth0", family: "ipv4", address: "192.168.1.20", public: false },
    ]);
  });

  it("reports the sudo login's own name, not root", async () => {
    const fake = new FakeHost({ login: "alice", sudo: "nopasswd" });
    const facts = await inspectHost(fake);
    expect(facts.user).toBe("alice");
    expect(facts.privilege).toBe("sudo");
    const plan = planHost(facts, desiredFor(fake), "opscrew provision");
    expect(plan.findings).toEqual([]);
    expect(plan.steps.find((step) => step.id === "sshd")?.params.permitRootLogin).toBe("no");
  });

  it("refuses with a plain finding when sudo needs a password, without running sudo scripts", async () => {
    const fake = new FakeHost({ login: "alice", sudo: "password" });
    const plan = await planFor(fake);
    expect(plan.findings.map((finding) => finding.code)).toEqual(["sudo-needs-password"]);
    expect(plan.findings[0]?.hint).toContain("NOPASSWD");
    expect(plan.steps.every((step) => step.state === "blocked")).toBe(true);
    expect(fake.calls.every((call) => !call.sudo)).toBe(true);
  });

  it("refuses a login that cannot become root", async () => {
    const fake = new FakeHost({ login: "alice", sudo: "none" });
    const plan = await planFor(fake);
    expect(plan.findings.map((finding) => finding.code)).toEqual(["no-root-access"]);
  });

  it.each([
    ["ubuntu-20.04", "amd64", "unsupported-os"],
    ["linuxmint-22", "amd64", "unsupported-os"],
    ["debian-12", "armhf", "unsupported-arch"],
  ] as const)("refuses %s on %s with %s", async (os, arch, code) => {
    const fake = new FakeHost({ os, arch });
    const plan = await planFor(fake);
    expect(plan.findings.map((finding) => finding.code)).toEqual([code]);
    expect(plan.findings[0]?.message).toMatch(/does not support|architecture/);
    expect(plan.steps.every((step) => step.state === "blocked")).toBe(true);
  });

  it("refuses a server without systemd", async () => {
    const fake = new FakeHost();
    fake.systemd = false;
    const plan = await planFor(fake);
    expect(plan.findings.map((finding) => finding.code)).toEqual(["no-systemd"]);
  });

  it("reads Docker from Docker's repository with its version and plugins", async () => {
    const fake = new FakeHost();
    fake.packages.set("docker-ce", "5:27.3.1-1~ubuntu.24.04~noble");
    fake.packages.set("docker-compose-plugin", "2.29.7");
    fake.dockerRunning = true;
    const facts = await inspectHost(fake);
    expect(facts.docker).toMatchObject({
      kind: "docker-repo",
      version: "27.3.1",
      running: true,
      composePlugin: true,
      buildxPlugin: false,
    });
  });
});

describe("inspectHost: OpsCrew's runtime files in each app's folder", () => {
  it("reads checksums of the rendered files and only presence and mode of the others", async () => {
    const fake = new FakeHost();
    await provision(fake);
    deployApp(fake, "shop");
    const facts = await inspectHost(fake);
    const sum = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
    expect(facts.runtimeFiles).toEqual([
      {
        app: "shop",
        name: "compose.yaml",
        kind: "file",
        owner: "deploy",
        group: "deploy",
        mode: "644",
        sha256: sum(fake.appFiles.get("shop")?.get("compose.yaml")?.content ?? ""),
      },
      // The app's site on the shared edge.
      {
        app: "shop",
        name: "site",
        kind: "file",
        owner: "deploy",
        group: "deploy",
        mode: "644",
        sha256: sum(fake.files.get("/srv/edge/sites/shop.caddy") ?? ""),
      },
      {
        app: "shop",
        name: ".env",
        kind: "file",
        owner: "deploy",
        group: "deploy",
        mode: "644",
        sha256: null,
      },
      {
        app: "shop",
        name: "app.env",
        kind: "file",
        owner: "deploy",
        group: "deploy",
        mode: "600",
        sha256: null,
      },
      { app: "shop", name: "app.env.previous", kind: "absent", sha256: null },
      { app: "shop", name: "agent.env", kind: "absent", sha256: null },
    ]);
  });

  it("reports no file on a fresh server", async () => {
    const facts = await inspectHost(new FakeHost());
    expect(facts.runtimeFiles).toEqual([]);
  });

  it("reads the app's nginx site on an edge that runs nginx", async () => {
    const fake = new FakeHost();
    await provision(fake);
    deployApp(fake, "shop");
    fake.files.set(
      "/srv/edge/compose.yaml",
      `${fake.files.get("/srv/edge/compose.yaml") ?? ""}x-opscrew-edge-proxy: nginx\n`,
    );
    fake.files.set("/srv/edge/sites/shop.conf", "server {\n}\n");
    const sum = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
    const site = (await inspectHost(fake)).runtimeFiles.find((file) => file.name === "site");
    expect(site?.sha256).toBe(sum("server {\n}\n"));
  });

  it("reads the app's OpenLiteSpeed site on an edge that runs OpenLiteSpeed", async () => {
    const fake = new FakeHost();
    await provision(fake);
    deployApp(fake, "shop");
    fake.files.set(
      "/srv/edge/compose.yaml",
      `${fake.files.get("/srv/edge/compose.yaml") ?? ""}x-opscrew-edge-proxy: openlitespeed\n`,
    );
    fake.files.set("/srv/edge/sites/shop.vhconf", "docRoot /var/www/opscrew/\n");
    const sum = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
    const site = (await inspectHost(fake)).runtimeFiles.find((file) => file.name === "site");
    expect(site?.sha256).toBe(sum("docRoot /var/www/opscrew/\n"));
  });

  it.skipIf(!BASH_AVAILABLE)(
    "hashes the site file of the edge's proxy: <app>.conf on nginx, <app>.vhconf on OpenLiteSpeed, <app>.caddy otherwise (real shell)",
    () => {
      const sh = new ShellHarness();
      try {
        const sum = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
        const site = () =>
          parseRuntimeFiles(sh.run(RUNTIME_FILES_SNIPPET).stdout).find(
            (file) => file.name === "site",
          );
        sh.write("/srv/apps/shop/compose.yaml", "services: {}\n");
        sh.write("/srv/edge/sites/shop.caddy", ":80 {\n}\n");
        sh.write("/srv/edge/sites/shop.conf", "server {\n}\n");
        sh.write("/srv/edge/sites/shop.vhconf", "docRoot /var/www/opscrew/\n");
        // An edge from before the proxy choice has no stamp: it runs Caddy.
        sh.write("/srv/edge/compose.yaml", "name: opscrew-edge\n");
        expect(site()?.sha256).toBe(sum(":80 {\n}\n"));
        sh.write("/srv/edge/compose.yaml", "name: opscrew-edge\nx-opscrew-edge-proxy: nginx\n");
        expect(site()?.sha256).toBe(sum("server {\n}\n"));
        sh.write(
          "/srv/edge/compose.yaml",
          "name: opscrew-edge\nx-opscrew-edge-proxy: openlitespeed\n",
        );
        expect(site()?.sha256).toBe(sum("docRoot /var/www/opscrew/\n"));
        sh.write("/srv/edge/compose.yaml", "name: opscrew-edge\nx-opscrew-edge-proxy: caddy\n");
        expect(site()?.sha256).toBe(sum(":80 {\n}\n"));
      } finally {
        sh.dispose();
      }
    },
  );

  it.skipIf(!BASH_AVAILABLE)(
    "prints no file content and no checksum of a file that holds secrets (real shell)",
    () => {
      const sh = new ShellHarness();
      try {
        const secret = fakeSecret("generic-password", "app-env");
        sh.write("/srv/apps/shop/compose.yaml", "services: {}\n");
        sh.write("/srv/edge/sites/shop.caddy", ":80 {\n}\n");
        sh.write("/srv/apps/shop/app.env", `SECRET_KEY=${secret}\n`);
        // The values the upload replaced, which a rollback puts back.
        sh.write("/srv/apps/shop/app.env.previous", `SECRET_KEY=${secret}-before\n`);
        sh.write("/srv/apps/shop/db.env", `POSTGRES_PASSWORD=${secret}\n`);
        // Each service's env file, by its name; other names are never reported.
        sh.write("/srv/apps/shop/search.env", `MEILI_MASTER_KEY=${secret}\n`);
        sh.write("/srv/apps/shop/Odd Name.env", `X=${secret}\n`);
        sh.write("/srv/apps/shop/notes.env.bak", `X=${secret}\n`);
        sh.write("/srv/apps/blog/compose.yaml", "services: {}\n");
        sh.write("/srv/apps/Not An App/compose.yaml", "services: {}\n");
        const result = sh.run(RUNTIME_FILES_SNIPPET);
        expect(result.status).toBe(0);
        const files = parseRuntimeFiles(result.stdout);
        expect(new Set(files.map((file) => file.app))).toEqual(new Set(["blog", "shop"]));
        const byName = new Map(
          files.filter((file) => file.app === "shop").map((file) => [file.name, file]),
        );
        const sum = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
        expect(byName.get("compose.yaml")).toMatchObject({
          kind: "file",
          sha256: sum("services: {}\n"),
        });
        // The app's site is read on the shared edge; blog has none there.
        expect(byName.get("site")?.sha256).toBe(sum(":80 {\n}\n"));
        expect(files.find((file) => file.app === "blog" && file.name === "site")?.kind).toBe(
          "absent",
        );
        expect(byName.get("app.env")).toMatchObject({ kind: "file", sha256: null });
        expect(byName.get("app.env.previous")).toMatchObject({ kind: "file", sha256: null });
        expect(byName.get("db.env")).toMatchObject({ kind: "file", sha256: null });
        expect(byName.get("search.env")).toMatchObject({ kind: "file", sha256: null });
        expect([...byName.keys()]).toEqual([
          "compose.yaml",
          "site",
          ".env",
          "app.env",
          "app.env.previous",
          "agent.env",
          "db.env",
          "search.env",
        ]);
        expect(files.filter((file) => file.app === "blog").map((file) => file.name)).not.toContain(
          "search.env",
        );
        expect(byName.get(".env")).toEqual({
          app: "shop",
          name: ".env",
          kind: "absent",
          sha256: null,
        });
        // Nothing about the secret files beyond their owner and mode reaches OpsCrew.
        expect(result.stdout).not.toContain(secret);
        expect(result.stdout).not.toContain(sum(`SECRET_KEY=${secret}\n`));
        expect(result.stdout).not.toContain(sum(`POSTGRES_PASSWORD=${secret}\n`));
        expect(result.stdout.match(/\b[0-9a-f]{64}\b/g)).toHaveLength(3);
      } finally {
        sh.dispose();
      }
    },
  );

  it.skipIf(!BASH_AVAILABLE)(
    "reads nothing through an app folder that is a symbolic link or not a directory (real shell)",
    () => {
      const sh = new ShellHarness();
      try {
        sh.write("/srv/apps/shop", "not a directory\n");
        const result = sh.run(RUNTIME_FILES_SNIPPET);
        expect(result.status).toBe(0);
        expect(result.stdout.trim()).toBe("");

        rmSync(sh.native("/srv/apps/shop"));
        sh.write("/srv/elsewhere/compose.yaml", "services: {}\n");
        let linked = true;
        try {
          symlinkSync(sh.native("/srv/elsewhere"), sh.native("/srv/apps/shop"), "junction");
        } catch {
          linked = false; // this machine cannot create links
        }
        if (linked && sh.run('[ -L "/srv/apps/shop" ]').status === 0) {
          expect(sh.run(RUNTIME_FILES_SNIPPET).stdout.trim()).toBe("");
        }
      } finally {
        sh.dispose();
      }
    },
  );

  it("keeps no checksum for a secret file and never follows links", () => {
    const hash = "a".repeat(64);
    expect(
      parseRuntimeFiles(
        [
          `shop app.env file deploy deploy 600 ${hash}`,
          "shop compose.yaml link",
          `shop site file root root 644 ${hash}`,
          "shop unknown.txt file root root 644 -",
          "Bad compose.yaml link",
        ].join("\n"),
      ),
    ).toEqual([
      { app: "shop", name: "compose.yaml", kind: "link", sha256: null },
      {
        app: "shop",
        name: "site",
        kind: "file",
        owner: "root",
        group: "root",
        mode: "644",
        sha256: hash,
      },
      { app: "shop", name: ".env", kind: "absent", sha256: null },
      {
        app: "shop",
        name: "app.env",
        kind: "file",
        owner: "deploy",
        group: "deploy",
        mode: "600",
        sha256: null,
      },
      { app: "shop", name: "app.env.previous", kind: "absent", sha256: null },
      { app: "shop", name: "agent.env", kind: "absent", sha256: null },
    ]);
    expect(RUNTIME_FILES_SNIPPET).toMatch(/if \[ -L "\$p" \]; then echo "\$app \$f link"/);
  });
});

describe("inspectHost: the kernel settings a host plan may raise", () => {
  it("reads the kernel's value and the one OpsCrew's file sets", async () => {
    expect(
      parseSysctl(
        ["live vm.max_map_count 65530", "file vm.max_map_count 262144", "live x", "odd line"].join(
          "\n",
        ),
      ),
    ).toEqual({ live: { "vm.max_map_count": 65530 }, file: { "vm.max_map_count": 262144 } });
    const fake = new FakeHost();
    expect((await inspectHost(fake)).sysctl).toEqual({
      live: { "vm.max_map_count": 65530 },
      file: {},
    });
  });

  it.skipIf(!BASH_AVAILABLE)("reads them with sysctl and from OpsCrew's file (real shell)", () => {
    const sh = new ShellHarness();
    try {
      sh.stub("sysctl", "echo 65530", { log: false });
      sh.write(
        "/etc/sysctl.d/90-opscrew.conf",
        "# Managed by OpsCrew.\nvm.max_map_count = 262144\n",
      );
      const path = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
      expect(parseSysctl(sh.run(`${path}\n${SYSCTL_SNIPPET}`).stdout)).toEqual({
        live: { "vm.max_map_count": 65530 },
        file: { "vm.max_map_count": 262144 },
      });
    } finally {
      sh.dispose();
    }
  });
});

describe("inspectHost: the apps' records and folders (real shell)", () => {
  it.skipIf(!BASH_AVAILABLE)(
    "prints each app's record on one line, and only folders with app names",
    () => {
      const sh = new ShellHarness();
      try {
        const record = { ...appRecordFor("shop"), hostnames: ["shop.example.com"] };
        sh.write("/etc/opscrew/apps/shop.json", `${JSON.stringify(record, null, 2)}\n`);
        sh.write("/etc/opscrew/apps/blog.json", "{");
        sh.write("/etc/opscrew/apps/notes.txt", "not a record\n");
        sh.write("/srv/apps/shop/compose.yaml", "services: {}\n");
        sh.write("/srv/data/shop/PG_VERSION", "17\n");
        sh.write("/srv/data/Bad Name/x", "\n");
        // Each app's tunnel connector in its own folder.
        const tunnelId = "6f1d0c2e-1111-4a5b-9c3d-0123456789ab";
        sh.write("/srv/opscrew/cloudflared/shop/compose.yaml", "services: {}\n");
        sh.write("/srv/opscrew/cloudflared/shop/tunnel.id", `${tunnelId}\n`);
        sh.write("/srv/opscrew/cloudflared/Bad Name/compose.yaml", "services: {}\n");
        // The harness moves the paths under its root; the server prints them as they are.
        const sections = splitSections(sh.run(inspectScript()).stdout.replaceAll(sh.root, ""));
        const addons = parseAddons(sections.get("addons")?.text ?? "");
        expect([...addons.keys()]).toEqual(["tunnel:shop"]);
        expect(addons.get("tunnel:shop")).toMatchObject({ secretFile: false, tunnelId });
        expect(parseAppRecords(sections.get("apps")?.text ?? "")).toEqual([
          { name: "blog", record: null },
          { name: "shop", record },
        ]);
        expect(
          parseDirs(sections.get("dirs")?.text ?? "").map((dir) => [dir.path, dir.kind]),
        ).toEqual([
          ["/srv/edge", "absent"],
          ["/srv/apps", "dir"],
          ["/srv/data", "dir"],
          ["/srv/runners", "absent"],
          ["/srv/apps/shop", "dir"],
          ["/srv/data/shop", "dir"],
        ]);
      } finally {
        sh.dispose();
      }
    },
  );
});

describe("inspectHost: a game agent's data folders in the apps' folders (real shell)", () => {
  it.skipIf(!BASH_AVAILABLE)(
    "lists each that is a folder or a file, by app in their order, never a symbolic link",
    () => {
      const sh = new ShellHarness();
      try {
        sh.write("/srv/apps/shop/game-data/world/level.dat", "world\n");
        sh.write("/srv/apps/shop/game-backups/world/b.tar.gz", "backup\n");
        sh.write("/srv/apps/shop/game-agent.audit.jsonl", "{}\n");
        // Not one of the game agent's data entries: its control folder is rebuilt by a deploy.
        sh.write("/srv/apps/shop/game-control/world/request", "\n");
        sh.write("/srv/apps/blog/game-config-recovery/world/server.properties", "\n");
        sh.write("/srv/apps/Bad Name/game-data/x", "\n");
        const listed = () =>
          parseGameData(
            splitSections(sh.run(inspectScript()).stdout.replaceAll(sh.root, "")).get("game-data")
              ?.text ?? "",
          );
        expect(listed()).toEqual([
          { app: "blog", name: "game-config-recovery" },
          { app: "shop", name: "game-data" },
          { app: "shop", name: "game-backups" },
          { app: "shop", name: "game-agent.audit.jsonl" },
        ]);

        // A symbolic link of that name leads elsewhere: it is not the app's data (#433, finding 2).
        sh.write("/srv/elsewhere/world/level.dat", "world\n");
        sh.write("/srv/apps/notes/compose.yaml", "services: {}\n");
        let linked = true;
        try {
          const link = sh.native("/srv/apps/notes/game-data");
          symlinkSync(sh.native("/srv/elsewhere"), link, "junction");
        } catch {
          linked = false; // this machine cannot create links
        }
        if (linked && sh.run('[ -L "/srv/apps/notes/game-data" ]').status === 0) {
          expect(listed().filter((item) => item.app === "notes")).toEqual([]);
        }
      } finally {
        sh.dispose();
      }
    },
  );
});

describe("the apps' bare-metal LinuxGSM game servers", () => {
  it.skipIf(!BASH_AVAILABLE)(
    "are listed by their unit, folder, environment file, journal access and user (#398)",
    () => {
      const sh = new ShellHarness();
      try {
        sh.write(
          "/etc/systemd/system/opscrew-gamesrv-cs2.service",
          `${LINUXGSM_UNIT_HEADER}\n[Unit]\n`,
        );
        sh.write("/etc/systemd/system/opscrew-gamesrv-other.service", "[Unit]\n");
        sh.write("/srv/gamesrv/cs2/.keep", "");
        sh.write("/srv/gamesrv/kept/.keep", "");
        sh.write("/etc/opscrew/gamesrv/old.env", "");
        sh.write("/etc/opscrew/gamesrv/cs2.installing", "");
        // The read-only journal helper and its sudoers rule, left without their unit.
        sh.write("/usr/local/libexec/opscrew-linuxgsm-journal-logs", "#!/bin/sh\n");
        sh.write("/etc/sudoers.d/opscrew-linuxgsm-journal-rules", "deploy ALL=(root)\n");
        sh.write("/etc/sudoers.d/opscrew-linuxgsm-journal-rules.tmp.42", "");
        sh.write("/etc/sudoers.d/opscrew-linuxgsm-journal-users", "");
        sh.stub(
          "stat",
          'case "$3" in */opscrew-linuxgsm-journal-users) echo 1000 ;; *) echo 0 ;; esac',
          {
            log: false,
          },
        );
        sh.stub(
          "getent",
          '[ "$1" = passwd ] && printf "%s\\n" "root:x:0:0::/root:/bin/sh" "gamesrv-old:x:998:998::/srv/gamesrv/old:/usr/sbin/nologin"',
          { log: false },
        );
        const script = sectionsScript(
          "t",
          INSPECT_SECTIONS.filter(([name]) => name === "linuxgsm"),
        );
        const mapped = script.replace(/\/etc\/sudoers\.d|\/usr\/local\/libexec/g, (p) =>
          sh.posix(p),
        );
        const text = splitSections(sh.run(mapped).stdout).get("linuxgsm")?.text ?? "";
        expect(parseLinuxGsmInstalls(text)).toEqual([
          { app: "cs2", unit: true, home: true },
          { app: "kept", unit: false, home: true },
          { app: "logs", unit: false, home: false, journal: true },
          { app: "old", unit: false, home: false, env: true },
          { app: "rules", unit: false, home: false, journal: true },
        ]);
        expect(parseLinuxGsmUsers(text)).toEqual(["gamesrv-old"]);
      } finally {
        sh.dispose();
      }
    },
  );
});

describe("docker info", () => {
  it.skipIf(!BASH_AVAILABLE)(
    "is asked once for the swarm, the firewall backend and the data root",
    () => {
      const sh = new ShellHarness();
      try {
        sh.write("/srv/docker/.keep", "");
        const info = {
          ID: "x",
          Driver: "overlay2",
          // Under the harness root, as the data root must exist.
          DockerRootDir: sh.posix("/srv/docker"),
          Swarm: { NodeID: "", LocalNodeState: "active", ControlAvailable: false },
          FirewallBackend: { Driver: "nftables", Info: [["ReloadedAt", "2026-11-18T10:00:00Z"]] },
          Warnings: null,
        };
        sh.write("/fixtures/info.json", `${JSON.stringify(info)}\n`);
        const dir = sh.posix("/fixtures");
        sh.stub("systemctl", 'case "$*" in "is-active --quiet docker") exit 0 ;; esac\nexit 1');
        sh.stub("docker", `[ "$*" = "info --format {{json .}}" ] && cat '${dir}/info.json'`);
        sh.stub("findmnt", 'echo "/dev/for$5"');
        const names = ["docker-swarm", "docker-firewall", "storage"];
        const script = sectionsScript(
          "t",
          INSPECT_SECTIONS.filter(([name]) => names.includes(name)),
        );
        const sections = splitSections(sh.run(script).stdout.replaceAll(sh.root, ""));
        expect(sh.calls().filter((call) => call.startsWith("docker "))).toEqual([
          "docker info --format {{json .}}",
        ]);
        expect(sections.get("docker-swarm")).toEqual({ text: "active", exit: 0 });
        const firewall = sections.get("docker-firewall") ?? { text: "", exit: 1 };
        expect(JSON.parse(firewall.text)).toEqual(info.FirewallBackend);
        expect(
          dockerFirewall({ daemonJson: { text: "", exit: 1 }, execStart: "", info: firewall.text }),
        ).toEqual({ backend: "nftables" });
        expect(sections.get("storage")?.text).toContain("docker /dev/for/srv/docker");

        // An older Docker has no FirewallBackend: the swarm still reads, the backend is empty.
        const { FirewallBackend: _, ...older } = info;
        sh.write("/fixtures/info.json", `${JSON.stringify(older)}\n`);
        const again = splitSections(sh.run(script).stdout.replaceAll(sh.root, ""));
        expect(again.get("docker-swarm")).toEqual({ text: "active", exit: 0 });
        expect(again.get("docker-firewall")).toEqual({ text: "", exit: 0 });

        // Docker not running: nothing is asked, and the sections fail as before.
        sh.stub("systemctl", "exit 3");
        sh.clearCalls();
        const down = splitSections(sh.run(script).stdout.replaceAll(sh.root, ""));
        expect(sh.calls().filter((call) => call.startsWith("docker "))).toEqual([]);
        expect(down.get("docker-swarm")?.exit).not.toBe(0);
        expect(down.get("docker-firewall")?.exit).not.toBe(0);
        expect(down.get("storage")?.text).toMatch(/^docker \/dev\/for\/var\/lib/m);
      } finally {
        sh.dispose();
      }
    },
  );
});

describe("dockerFirewall", () => {
  const none = { text: "", exit: 1 };
  const json = (text: string) => ({ text, exit: 0 });
  it("is iptables by default", () => {
    expect(dockerFirewall({ daemonJson: none, execStart: "", info: "" })).toEqual({
      backend: "iptables",
    });
    expect(
      dockerFirewall({ daemonJson: none, execStart: "", info: '{"Driver":"iptables"}' }),
    ).toEqual({ backend: "iptables" });
  });

  it("sees the nftables backend in daemon.json, the flags or docker info", () => {
    for (const input of [
      { daemonJson: json('{ "firewall-backend": "nftables" }'), execStart: "", info: "" },
      { daemonJson: none, execStart: "/usr/bin/dockerd --firewall-backend=nftables", info: "" },
      { daemonJson: none, execStart: "", info: '{"Driver":"nftables"}' },
    ]) {
      expect(dockerFirewall(input).backend).toBe("nftables");
    }
  });

  it("sees iptables turned off, and the nftables backend in the unit's environment", () => {
    expect(
      dockerFirewall({ daemonJson: json('{ "iptables": false }'), execStart: "", info: "" })
        .backend,
    ).toBe("off");
    expect(
      dockerFirewall({ daemonJson: none, execStart: "dockerd --iptables=false", info: "" }).backend,
    ).toBe("off");
    expect(
      dockerFirewall({
        daemonJson: none,
        execStart:
          "ExecStart={ argv[]=/usr/bin/dockerd }\nEnvironment=DOCKER_FIREWALL_BACKEND=nftables",
        info: "",
      }).backend,
    ).toBe("nftables");
    // ip6tables does not matter: the filter mode publishes on IPv4 only.
    expect(
      dockerFirewall({ daemonJson: json('{ "ip6tables": false }'), execStart: "", info: "" }),
    ).toEqual({ backend: "iptables" });
  });

  it("reads OpsCrew's web filter on a fresh server as absent", async () => {
    const facts = await inspectHost(new FakeHost());
    expect(facts.webFilter).toMatchObject({
      backend: "iptables",
      files: { script: null, unit: null, dropIn: null },
      enabled: false,
      active: false,
      rules4: { chain: null },
    });
    expect(facts.webFilter).not.toHaveProperty("table6");
    expect(facts.webFilter.files).not.toHaveProperty("nftDropIn");
  });

  it("reads the IPv6 table's hash and the unit's nftables drop-in, never an address", async () => {
    const fake = new FakeHost();
    const table = "a".repeat(64);
    fake.web6 = table;
    fake.files.set("/etc/systemd/system/opscrew-web-filter.service.d/nftables.conf", "[Unit]\n");
    const facts = await inspectHost(fake);
    expect(facts.webFilter.table6).toBe(table);
    expect(facts.webFilter.files.nftDropIn).toMatch(/^[0-9a-f]{64}$/);
    // The section prints a hash; anything else is no table.
    const script = inspectScript();
    expect(script).toContain('echo "table6 $(table6_hash)"');
    expect(script).toContain(
      "nftdropin:/etc/systemd/system/opscrew-web-filter.service.d/nftables.conf",
    );
  });

  it("parses running Docker Swarm stack names and marks manager docker stack ls failures (#623)", async () => {
    expect(inspectScript()).toContain("docker stack ls --format '{{.Name}}'");
    expect(inspectScript()).toContain("---OPSCREW_SWARM_STACKS_FAILED---");
    const fake = new FakeHost();
    expect((await inspectHost(fake)).docker.swarmStacks).toBeUndefined();
    expect((await inspectHost(fake)).docker.swarmStacksCheckFailed).toBeUndefined();

    fake.dockerRunning = true;
    expect((await inspectHost(fake)).docker.swarmStacks).toBeUndefined();
    expect((await inspectHost(fake)).docker.swarmStacksCheckFailed).toBeUndefined();

    fake.swarm = true;
    fake.swarmStacks = ["opscrew-shop", "other-stack", "opscrew-shop"];
    expect((await inspectHost(fake)).docker.swarmStacks).toEqual(["opscrew-shop", "other-stack"]);
    expect((await inspectHost(fake)).docker.swarmStacksCheckFailed).toBeUndefined();

    fake.swarmStacksFailed = true;
    const failed = await inspectHost(fake);
    expect(failed.docker.swarmStacksCheckFailed).toBe(true);
    expect(failed.docker.swarmStacks).toBeUndefined();
  });

  it.skipIf(!BASH_AVAILABLE)(
    "runs docker stack ls only on an active Swarm manager and marks its failure (#623)",
    () => {
      const sh = new ShellHarness();
      try {
        const dir = sh.posix("/fixtures");
        const script = sectionsScript(
          "t",
          INSPECT_SECTIONS.filter(([name]) => name === "docker-swarm-stacks"),
        );
        sh.stub("systemctl", 'case "$*" in "is-active --quiet docker") exit 0 ;; esac\nexit 1');
        sh.stub(
          "docker",
          `if [ "$1" = "info" ]; then cat '${dir}/info.json'; exit 0; fi\nif [ "$1" = "stack" ]; then exit 1; fi\nexit 1`,
        );

        // Worker node (ControlAvailable: false): never calls docker stack ls, no failure marker.
        sh.write(
          "/fixtures/info.json",
          `${JSON.stringify({ Swarm: { LocalNodeState: "active", ControlAvailable: false } })}\n`,
        );
        const worker = splitSections(sh.run(script).stdout);
        expect(worker.get("docker-swarm-stacks")?.text).toBe("");
        expect(sh.calls().some((c) => c.startsWith("docker stack"))).toBe(false);

        // Inactive Swarm: never calls docker stack ls, no failure marker.
        sh.clearCalls();
        sh.write(
          "/fixtures/info.json",
          `${JSON.stringify({ Swarm: { LocalNodeState: "inactive", ControlAvailable: false } })}\n`,
        );
        const inactive = splitSections(sh.run(script).stdout);
        expect(inactive.get("docker-swarm-stacks")?.text).toBe("");
        expect(sh.calls().some((c) => c.startsWith("docker stack"))).toBe(false);

        // Active manager with failing docker stack ls: prints the failure marker.
        sh.clearCalls();
        sh.write(
          "/fixtures/info.json",
          `${JSON.stringify({ Swarm: { LocalNodeState: "active", ControlAvailable: true } })}\n`,
        );
        const managerFailed = splitSections(sh.run(script).stdout);
        expect(managerFailed.get("docker-swarm-stacks")?.text).toBe(
          "---OPSCREW_SWARM_STACKS_FAILED---",
        );
        expect(sh.calls().some((c) => c.startsWith("docker stack ls"))).toBe(true);
      } finally {
        sh.dispose();
      }
    },
  );
});
