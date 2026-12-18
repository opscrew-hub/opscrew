import type { DeployPlan } from "@opscrew/plan-schema";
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
      expect(text).toContain("After `opscrew rotate <name>`, the next deploy updates `app.env`.");
      expect(text).toContain("Update the game's config by hand with the new values.");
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

    it("names the server the database lives on in Tear it down", () => {
      const text = runbook(nativeServersPlan({ host: "hetzner", game: "armarserver" }));
      expect(text).toContain(
        "- **Snapshot first:** because `db` lives on the server `data`, OpsCrew takes a snapshot of that server before",
      );
      expect(text).toContain(
        "- **Snapshot first (the game server):** because automated backups are on for this server, OpsCrew takes a Hetzner snapshot of the server",
      );
      expect(text).not.toContain("because the database lives on the server,");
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
      const text = runbook(nativeServersPlan({ host: "own", game: "armarserver" }));
      const start = text.indexOf("## Backups");
      const backups = text.slice(start, text.indexOf("\n## ", start + 3));
      expect(backups).toContain("Copy the game folder `/srv/gamesrv/bot` off the server");
      expect(backups).toContain(
        "`opscrew snapshot` takes a snapshot of the app's data on the server each service runs on (`db` on `data`)",
      );
      expect(backups).toContain("OpsCrew cannot back up the servers\nthemselves");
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
