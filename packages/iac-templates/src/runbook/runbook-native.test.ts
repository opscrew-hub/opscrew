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

    it("shows the extra server's containers the way a Docker app's runbook does", () => {
      const plan = nativeServersPlan({ host: "own", game: "armarserver" });
      expect(serverCommands(plan, ["ssh -i key deploy@<server>"])).toEqual([
        "```bash",
        "ssh -i key deploy@<server>",
        "systemctl status opscrew-gamesrv-bot.service",
        "# On the server data, logged in the same way at that server's address:",
        "cd /srv/apps/bot",
        "docker compose ps",
        "```",
      ]);
      const both = nativeServersPlan({ host: "own", game: "armarserver", serviceOnGameHost: true });
      expect(serverCommands(both, ["ssh -i key deploy@<server>"])).toEqual([
        "```bash",
        "ssh -i key deploy@<server>",
        "systemctl status opscrew-gamesrv-bot.service",
        "cd /srv/apps/bot",
        "docker compose ps",
        "# On the server data, logged in the same way at that server's address:",
        "cd /srv/apps/bot",
        "docker compose ps",
        "```",
      ]);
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
