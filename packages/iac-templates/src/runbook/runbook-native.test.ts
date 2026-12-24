import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext } from "../__fixtures__/plans";
import {
  type NativeGame,
  nativePlan,
  nativeServersPlan,
} from "../workflow/__fixtures__/native-servers";
import { renderRunbook } from "./index";
import { serverCommands } from "./shared";

const ctx = testContext({ projectId: "shop-0123456789ab" });
const HEADING = "## Bare-metal LinuxGSM";

function runbook(plan: DeployPlan): string {
  return renderRunbook(plan, ctx).content;
}

/** The runbook's section under `heading`, up to the next `## ` heading. */
function part(text: string, heading: string): string {
  const start = text.indexOf(heading);
  if (start < 0) throw new Error(`no ${heading}`);
  const end = text.indexOf("\n## ", start + heading.length);
  return text.slice(start, end < 0 ? undefined : end);
}

/** `plan` with `edit` applied, parsed again. */
function edited(plan: DeployPlan, edit: (plan: DeployPlan) => Partial<DeployPlan>): DeployPlan {
  return DeployPlanSchema.parse({ ...plan, ...edit(plan) });
}

/** `data` moved to Contabo, whose snapshots go with the server. */
function onContabo(plan: DeployPlan): DeployPlan {
  return edited(plan, (p) => ({
    servers: (p.servers ?? []).map((server) => ({
      ...server,
      target: {
        provider: "contabo",
        mode: "vps-compose",
        location: "EU",
        serverType: "V153",
        backups: false,
      },
    })),
  }));
}

/** Only Valkey `cache` (mode cache), now on `data`, whose backups are off. */
function cacheOnlyOnData(): DeployPlan {
  const plan = nativeServersPlan({ host: "hetzner", game: "armarserver", serviceOnGameHost: true });
  return edited(plan, (p) => ({
    services: p.services
      .filter((service) => service.name === "cache")
      .map((service) => ({ ...service, server: "data" })),
    servers: (p.servers ?? []).map((server) => ({
      ...server,
      target: { ...server.target, backups: false } as typeof server.target,
    })),
  }));
}

/** The runbook's "Bare-metal LinuxGSM" section, up to the next `## ` heading. */
function section(plan: DeployPlan): string {
  const content = runbook(plan);
  const start = content.indexOf(HEADING);
  if (start < 0) throw new Error("no LinuxGSM section");
  const end = content.indexOf("\n## ", start + HEADING.length);
  return content.slice(start, end < 0 ? undefined : end);
}

describe("the runbook of a native LinuxGSM game", () => {
  describe("without a service on another server, byte for byte as before (093)", () => {
    for (const host of ["own", "hetzner"] as const) {
      for (const postgres of [false, true]) {
        it(`on ${host}${postgres ? " with PostgreSQL on the game host" : ""}`, () => {
          expect(runbook(nativePlan(host, { postgres }))).toMatchSnapshot();
        });
      }
    }
  });

  describe("with a service on another server (093, FR-9341)", () => {
    const layouts: { host: "own" | "hetzner"; game: NativeGame }[] = [
      { host: "hetzner", game: "armarserver" },
      { host: "hetzner", game: "mcserver" },
      { host: "own", game: "armarserver" },
      { host: "own", game: "mcserver" },
    ];
    for (const { host, game } of layouts) {
      it(`renders ${game} on ${host} with its service on data`, () => {
        expect(runbook(nativeServersPlan({ host, game }))).toMatchSnapshot();
      });
    }

    it("lists each service with its server and the address and port the game uses", () => {
      expect(section(nativeServersPlan({ host: "hetzner", game: "armarserver" }))).toContain(
        "| `db` | `data` | 10.200.4.2:5432, over the private network |",
      );
      expect(section(nativeServersPlan({ host: "own", game: "mcserver" }))).toContain(
        "| `mysql` | `data` | 10.200.4.2:3306, over the private network |",
      );
    });

    it("gives the pooler's port in the pooler variant", () => {
      const text = section(
        nativeServersPlan({ host: "hetzner", game: "armarserver", pooler: true }),
      );
      expect(text).toContain("| `db` | `data` | 10.200.4.2:6432, over the private network |");
      expect(text).not.toContain(":5432");
    });

    it("says the workflow deploys them, where the login is, and to update the game's config after a rotation", () => {
      const text = section(nativeServersPlan({ host: "own", game: "armarserver" }));
      expect(text).toContain("### Services on other servers");
      expect(text).toContain(
        "The workflow deploys each of them with Docker Compose on its server, then checks that the game server reaches it.",
      );
      expect(text).toContain("`/srv/apps/bot/app.env` on the game server");
      expect(text).toContain(
        "`opscrew rotate <name>` writes the new values to `app.env` and stops the old ones: copy them into that config, then restart the game.",
      );
      // Only the services on the game host get the Compose line about this host.
      expect(text).not.toContain("The workflow also deploys the supporting services");
      expect(
        section(nativeServersPlan({ host: "own", game: "armarserver", serviceOnGameHost: true })),
      ).toContain("The workflow also deploys the supporting services with Docker Compose.");
    });

    it("names the mesh address on a mesh-only network", () => {
      expect(
        section(nativeServersPlan({ host: "hetzner", game: "armarserver", meshOnly: true })),
      ).toContain("| `db` | `data` | 100.64.0.11:5432, over the private network |");
    });

    it("gives each extra server's ssh line and containers the way a Docker app's runbook does", () => {
      const key = "~/.opscrew/projects/shop-0123456789ab/deploy_key";
      const after = [
        "",
        'The server `data`, over the private network (with this computer on it, see "Devices and SSH"):',
        "",
        "```bash",
        `ssh -i ${key} deploy@10.200.4.2`,
        "cd /srv/apps/bot",
        "docker compose ps",
        "```",
      ];
      const plan = nativeServersPlan({ host: "own", game: "armarserver" });
      expect(serverCommands(plan, ["ssh -i key deploy@<server>"], key)).toEqual([
        "```bash",
        "ssh -i key deploy@<server>",
        "systemctl status opscrew-gamesrv-bot.service",
        "```",
        ...after,
      ]);
      const both = nativeServersPlan({ host: "own", game: "armarserver", serviceOnGameHost: true });
      expect(serverCommands(both, ["ssh -i key deploy@<server>"], key)).toEqual([
        "```bash",
        "ssh -i key deploy@<server>",
        "systemctl status opscrew-gamesrv-bot.service",
        "cd /srv/apps/bot",
        "docker compose ps",
        "```",
        ...after,
      ]);
      for (const host of ["own", "hetzner"] as const) {
        expect(runbook(nativeServersPlan({ host, game: "armarserver" }))).toContain(
          `ssh -i ${key} deploy@10.200.4.2`,
        );
      }
      expect(
        runbook(nativeServersPlan({ host: "hetzner", game: "armarserver", meshOnly: true })),
      ).toContain(`ssh -i ${key} deploy@100.64.0.11`);
    });

    it("names the database's real server in At a glance", () => {
      expect(runbook(nativeServersPlan({ host: "hetzner", game: "armarserver" }))).toContain(
        "| Database | PostgreSQL 17 on the server `data`, data in `/srv/data/bot` there (see Components); Hetzner automated backups are on for the game server |",
      );
      const both = runbook(
        nativeServersPlan({ host: "own", game: "mcserver", serviceOnGameHost: true }),
      );
      expect(both).toMatch(
        /\| Database \| Valkey \S+ on the game server, data in `\/srv\/data\/sandbox`; MariaDB \S+ on the server `data`, data in `\/srv\/data\/sandbox` there \(see Components\);/,
      );
    });

    it("adds -p for an extra server's recorded SSH port other than 22", () => {
      const key = "~/.opscrew/projects/shop-0123456789ab/deploy_key";
      const plan = nativeServersPlan({ host: "own", game: "armarserver" });
      const ssh = (ports?: Record<string, number>) =>
        serverCommands(plan, ["ssh -i key deploy@<server>"], key, ports).find((line) =>
          line.includes("10.200.4.2"),
        );
      expect(ssh({ data: 2222 })).toBe(`ssh -p 2222 -i ${key} deploy@10.200.4.2`);
      expect(ssh({ data: 22 })).toBe(`ssh -i ${key} deploy@10.200.4.2`);
      expect(ssh()).toBe(`ssh -i ${key} deploy@10.200.4.2`);
      for (const host of ["own", "hetzner"] as const) {
        expect(
          renderRunbook(nativeServersPlan({ host, game: "armarserver" }), {
            ...ctx,
            serverSshPorts: { data: 2222 },
          }).content,
        ).toContain(`ssh -p 2222 -i ${key} deploy@10.200.4.2`);
      }
    });

    it("says whose backups cover what in the cloud runbook's Database backups", () => {
      const text = runbook(nativeServersPlan({ host: "hetzner", game: "armarserver" }));
      const start = text.indexOf("## Database backups");
      const section = text.slice(start, text.indexOf("\n## ", start + 3));
      expect(section).toContain(
        "The database `db` runs on the server `data`. `opscrew snapshot` takes a snapshot of its data there,",
      );
      expect(section).toContain("Hetzner's automated backups of the server `data` are on as well.");
      expect(section).toContain(
        "For the game server: Hetzner takes a backup of the whole server every day and keeps the last seven",
      );
      expect(section).toContain(
        "You can also dump the database by hand on the server `data`, in `/srv/apps/bot`:",
      );
      expect(section).not.toContain("\nHetzner takes a backup of the whole server");
    });

    it("names the server the database lives on in Tear it down, as destroy snapshots it", () => {
      const text = part(
        runbook(nativeServersPlan({ host: "hetzner", game: "armarserver" })),
        "## Tear it down",
      );
      expect(text).toContain(
        "- **The server `data`:** `opscrew destroy` deletes it after you type its name (`bot-data`). Because `db` keeps data on it and its automated backups are on, OpsCrew first takes a Hetzner snapshot of it (skip it with `--no-snapshot`).",
      );
      expect(text).toContain(
        "- **Snapshot first (the game server):** because automated backups are on for this server, OpsCrew takes a Hetzner snapshot of the server",
      );
      expect(text).not.toContain("because the database lives on the server,");
    });

    it("takes no provider snapshot of an extra server whose snapshots go with it", () => {
      for (const host of ["hetzner", "own"] as const) {
        const text = part(
          runbook(onContabo(nativeServersPlan({ host, game: "armarserver" }))),
          "## Tear it down",
        );
        expect(text).toContain(
          "- **The server `data`:** `opscrew destroy` deletes it after you type its name (`bot-data`). OpsCrew takes no Contabo snapshot of it: Contabo deletes a server's snapshots with the server, so one would not keep its data. With data on it, `opscrew destroy` offers to stop first so you can take OpsCrew's own snapshot (`opscrew snapshot`).",
        );
      }
    });

    it("names the environment in the extra server's destroy and snapshot commands (review of T9304)", () => {
      const envs = { ...ctx, environments: ["prod", "staging"] };
      for (const host of ["hetzner", "own"] as const) {
        const plain = renderRunbook(nativeServersPlan({ host, game: "armarserver" }), envs);
        expect(part(plain.content, "## Tear it down")).toContain(
          "- **The server `data`:** `opscrew destroy --env prod` deletes it after you type its name (`bot-data`).",
        );
        const contabo = renderRunbook(
          onContabo(nativeServersPlan({ host, game: "armarserver" })),
          envs,
        );
        expect(part(contabo.content, "## Tear it down")).toContain(
          "`opscrew destroy --env prod` offers to stop first so you can take OpsCrew's own snapshot (`opscrew snapshot --env prod`).",
        );
      }
    });

    it("takes no snapshot of an extra server that keeps only a cache, nor of the game server for one", () => {
      const text = part(runbook(cacheOnlyOnData()), "## Tear it down");
      expect(text).toContain(
        "- **The server `data`:** `opscrew destroy` deletes it after you type its name (`bot-data`). None of the app's services keeps data on it, so OpsCrew takes no snapshot first.",
      );
      const cacheOnGame = edited(
        nativeServersPlan({ host: "hetzner", game: "armarserver", serviceOnGameHost: true }),
        (p) => ({ target: { ...p.target, backups: false } as typeof p.target }),
      );
      expect(part(runbook(cacheOnGame), "## Tear it down")).toContain(
        "- OpsCrew does not take an automatic snapshot of this game before deleting the server.",
      );
    });

    it("says in the own runbook that destroy deletes the cloud data server, and when it snapshots it", () => {
      const text = runbook(nativeServersPlan({ host: "own", game: "armarserver" }));
      const backups = part(text, "## Backups");
      expect(backups).toContain(
        "OpsCrew takes no snapshot of the game server before destroy. Keep separate backups of the server itself.",
      );
      expect(backups).toContain(
        '`opscrew destroy` deletes the server `data`, which OpsCrew created; "Tear it down" says when it takes a snapshot first.',
      );
      expect(backups).toContain("`opscrew destroy` takes no snapshot of your own server.");
      expect(backups).toContain("OpsCrew cannot back up your own server: back it up");
      expect(backups).not.toContain("`opscrew destroy` takes no snapshot first.");
      const teardown = part(text, "## Tear it down");
      expect(teardown).toContain("- **App data on your server:**");
      expect(teardown).toContain(
        "- **The server `data`:** `opscrew destroy` deletes it after you type its name (`bot-data`). Because `db` keeps data on it and its automated backups are on, OpsCrew first takes a Hetzner snapshot of it (skip it with `--no-snapshot`).",
      );
    });

    it("lists the service under its own server in Components, not as a container on the game host", () => {
      const text = runbook(nativeServersPlan({ host: "own", game: "mcserver" }));
      const start = text.indexOf("## Components");
      const components = text.slice(start, text.indexOf("\n## ", start + 3));
      expect(components).not.toContain("Supporting containers use the Compose project");
      expect(components).toMatch(
        /\| LinuxGSM \| `mcserver` \| No unit limit \| `\/srv\/gamesrv\/sandbox` \|\n\n/,
      );
      expect(components).toContain(
        "On other servers, each in the Compose project `sandbox` in `/srv/apps/sandbox` on its server:",
      );
      expect(components).toMatch(
        /\| `mysql` \| `data` \| MariaDB \S+ \(GPL-2\.0\) \| 384 MB \| `\/srv\/data\/sandbox\/mysql` \|/,
      );
      const both = runbook(
        nativeServersPlan({ host: "own", game: "mcserver", serviceOnGameHost: true }),
      );
      expect(both).toContain(
        "Supporting containers on the game server use the Compose project `sandbox` in `/srv/apps/sandbox`.",
      );
    });

    it("describes the game, not Docker processes, in the network table's app row", () => {
      expect(runbook(nativeServersPlan({ host: "own", game: "armarserver" }))).toContain(
        "| `app` | your own server | the game (`armarserver`, under systemd) | 10.200.4.1, UDP 51820 (`wg-opscrew0`) |",
      );
      expect(
        runbook(nativeServersPlan({ host: "own", game: "mcserver", serviceOnGameHost: true })),
      ).toContain(
        "| `app` | your own server | the game (`mcserver`, under systemd), Valkey (`cache`) |",
      );
    });

    it("covers the service on data in the own-server Backups section", () => {
      const backups = part(
        runbook(nativeServersPlan({ host: "own", game: "armarserver" })),
        "## Backups",
      );
      expect(backups).toContain("Copy the game folder `/srv/gamesrv/bot` off the server");
      expect(backups).toContain(
        "`opscrew snapshot` takes a snapshot of the app's data on the server each service runs on (`db` on `data`),",
      );
      expect(
        part(
          runbook(nativeServersPlan({ host: "own", game: "armarserver", serviceOnGameHost: true })),
          "## Backups",
        ),
      ).toContain("(`db` on `data`, the others on the game server),");
    });

    it("names the config files its agent edits, those in the home folder too", () => {
      const lines = (writableConfigs: object[]) => {
        const plan = edited(nativePlan(), (p) => ({
          gameServer: {
            ...p.gameServer,
            agent: {
              enabled: true,
              console: "linuxgsm",
              allowedActions: ["config-edit"],
              writableConfigs,
            },
          } as DeployPlan["gameServer"],
        }));
        return part(runbook(plan), "### Game action agent");
      };
      const legacy = { path: "server.cfg", allowedKeys: ["name"] };
      const home = {
        root: "home",
        path: "Zomboid/Server/a.ini",
        format: "ini",
        fields: [{ pointer: "/MaxPlayers", type: "integer", min: 1, max: 32 }],
      };
      const old = lines([legacy]);
      expect(old).toContain("Edit only approved keys in existing key=value files under");
      expect(old).not.toContain("home folder");
      const typed = lines([legacy, home]);
      expect(typed).toContain("Edit only approved keys in existing config files under");
      expect(typed).toContain(
        "The plan also grants fields of `/srv/gamesrv/bot/Zomboid/Server/a.ini`, in the game user's home folder.",
      );
    });

    it("prints no login value and no private key", () => {
      for (const plan of [
        nativeServersPlan({ host: "own", game: "armarserver", pooler: true }),
        nativeServersPlan({ host: "hetzner", game: "mcserver" }),
      ]) {
        const text = runbook(plan);
        expect(text).not.toMatch(/postgres(ql)?:\/\/|mysql:\/\/|PRIVATE KEY|PrivateKey\s*=/);
        expect(text).not.toMatch(/(PASSWORD|_URL)=/);
      }
    });
  });
});

describe("Tear it down of a native game with services on the user's own server (093)", () => {
  /** `plan` with `data` a server the user owns. */
  const onOwnData = (plan: DeployPlan): DeployPlan =>
    edited(plan, (p) => ({
      servers: (p.servers ?? []).map((server) => ({
        ...server,
        target: { provider: "own", mode: "vps-compose", arch: "amd64" },
      })),
    }));

  it.each(["own", "hetzner"] as const)(
    "says what destroy does with the database there, as destroy does it (game host: %s)",
    (host) => {
      const text = part(
        runbook(onOwnData(nativeServersPlan({ host, game: "armarserver" }))),
        "## Tear it down",
      );
      const line = text.split("\n").filter((l) => l.startsWith("- **The server `data`:**"));
      expect(line).toHaveLength(1);
      expect(line[0]).toContain("your own server, so it stays");
      expect(line[0]).toContain("The data of `db` there stays unless you add `--delete-data`");
      expect(line[0]).toContain("OpsCrew takes no snapshot of it first");
    },
  );

  it("doesn't speak of data where only a cache runs", () => {
    const text = part(runbook(onOwnData(cacheOnlyOnData())), "## Tear it down");
    expect(text).toContain("- **The server `data`:** your own server, so it stays.");
    expect(text).not.toContain("The data of");
  });

  it("keeps a server OpsCrew created as it was", () => {
    const text = part(
      runbook(nativeServersPlan({ host: "own", game: "armarserver" })),
      "## Tear it down",
    );
    expect(text).toContain("deletes it after you type its name");
    expect(text).not.toContain("your own server, so it stays");
  });
});
