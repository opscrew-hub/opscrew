import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import { MONITORING } from "../addons/__fixtures__/plans";
import { withPlacement, withServices } from "../catalog/__fixtures__/plans";
import { splitPlan, withSqlite } from "../workflow/__fixtures__/plans";
import { renderRunbook } from "./index";
import { serverCommands } from "./shared";

const ctx = testContext({ projectId: "shop-0123456789ab" });
const KEY = "~/.opscrew/projects/shop-0123456789ab/deploy_key";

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

/** Fields to change, as the schema reads them (its defaults fill in the rest). */
type Edit = (plan: DeployPlan) => Record<string, unknown>;

/** `plan` with `edit` applied, parsed again. */
function edited(plan: DeployPlan, edit: Edit): DeployPlan {
  return DeployPlanSchema.parse({ ...plan, ...edit(plan) });
}

/** `plan` on a server the user owns. */
function onOwn(plan: DeployPlan): DeployPlan {
  return edited(plan, () => ({
    target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" },
  }));
}

/** `plan` with its app's server's backups off. */
function appBackupsOff(plan: DeployPlan): DeployPlan {
  return edited(plan, (p) => ({ target: { ...p.target, backups: false } as typeof p.target }));
}

/**
 * The shared test plan with self-hosted monitoring on its own Hetzner server `monitoring`, which
 * holds none of the app's services (PostgreSQL `db` stays on the app's server).
 */
function monitoringServerPlan(): DeployPlan {
  const placed = withPlacement(testPlan({ domain: "example.com" }), {
    servers: { monitoring: "hetzner" },
    placed: { db: "monitoring" },
  });
  return DeployPlanSchema.parse({
    ...placed,
    services: placed.services.map(({ server: _, ...service }) => service),
    observability: {
      monitoring: { ...MONITORING, where: { kind: "server", server: "monitoring" } },
    },
  });
}

describe("the runbook of a Docker app with services on extra servers (#431)", () => {
  it("names each service's server in At a glance, and whose backups are on", () => {
    expect(runbook(splitPlan())).toContain(
      "| Database | Valkey 8 on the app's server, data in `/srv/data/shop`; PostgreSQL 17 and MongoDB 8.0 on the server `data`, data in `/srv/data/shop` there; MySQL 8.4 on the server `box-2`, data in `/srv/data/shop` there (see Components); Hetzner automated backups are on for the app's server |",
    );
    expect(runbook(appBackupsOff(splitPlan()))).toMatch(
      /\| Database \| [^\n]* \(see Components\); automated backups of the app's server are off \|/,
    );
  });

  it("lists the services on other servers by server in Components", () => {
    const components = part(runbook(splitPlan()), "## Components");
    expect(components).toContain(
      "The app runs as the Docker Compose project `shop` in `/srv/apps/shop` on the app's server. Each component is a",
    );
    expect(components).toMatch(
      /\| `cache` \| Valkey 8 \(\S+\) \| \d+ MB \| `\/srv\/data\/shop\/cache` \|/,
    );
    expect(components).not.toMatch(/\| `db` \| PostgreSQL/);
    expect(components).toContain(
      "On other servers, each in the Compose project `shop` in `/srv/apps/shop` on its server:",
    );
    expect(components).toMatch(
      /\| `db` \| `data` \| PostgreSQL 17 \(\S+\) \| \d+ MB \| `\/srv\/data\/shop\/db` \|/,
    );
    expect(components).toMatch(
      /\| `orders` \| `box-2` \| MySQL 8\.4 \(\S+\) \| \d+ MB \| `\/srv\/data\/shop\/orders` \|/,
    );
  });

  it("gives each extra server holding a service its ssh line and containers", () => {
    expect(
      serverCommands(splitPlan(), ["ssh -i key deploy@<server>"], KEY, { "box-2": 2222 }),
    ).toEqual([
      "```bash",
      "ssh -i key deploy@<server>",
      "cd /srv/apps/shop",
      "docker compose ps                 # what is running",
      "docker compose logs -f app        # follow the app's logs",
      "docker compose restart app        # restart the app",
      "```",
      "",
      'The server `data`, over the private network (with this computer on it, see "Devices and SSH"):',
      "",
      "```bash",
      `ssh -i ${KEY} deploy@10.200.4.2`,
      "cd /srv/apps/shop",
      "docker compose ps",
      "```",
      "",
      'The server `box-2`, over the private network (with this computer on it, see "Devices and SSH"):',
      "",
      "```bash",
      `ssh -p 2222 -i ${KEY} deploy@10.200.4.3`,
      "cd /srv/apps/shop",
      "docker compose ps",
      "```",
    ]);
    expect(part(runbook(splitPlan()), "## Connect to the server")).toContain(
      `ssh -i ${KEY} deploy@10.200.4.2`,
    );
  });

  it("says whose backups cover what in Database backups", () => {
    const section = part(runbook(splitPlan()), "## Database backups");
    expect(section).toContain(
      "The database `db` runs on the server `data`. `opscrew snapshot` takes a snapshot of its data there,",
    );
    expect(section).toContain("Hetzner's automated backups of the server `data` are on as well.");
    expect(section).toContain(
      "For the app's server: Hetzner takes a backup of the whole server every day and keeps the last seven",
    );
    expect(section).toContain(
      "You can also dump the database by hand on the server `data`, in `/srv/apps/shop`:",
    );
    expect(section).not.toContain("\nHetzner takes a backup of the whole server");
    expect(section).toContain("https://docs.opscrew.dev/database-access/");
    expect(part(runbook(appBackupsOff(splitPlan())), "## Database backups")).toContain(
      "Automated backups of the app's server are off.",
    );
  });

  it("covers every server OpsCrew created in the Cost row", () => {
    expect(runbook(splitPlan())).toMatch(
      /\| Cost \| [^\n|]*\), for the app's server and the server `data` together \|/,
    );
  });

  it("names the extra server in Tear it down, and snapshots each server as destroy does", () => {
    const text = part(runbook(splitPlan()), "## Tear it down");
    expect(text).toContain(
      "It also deletes the extra server OpsCrew created for this app, after you type its own name (below).",
    );
    expect(text).toContain(
      "- **The server `data`:** `opscrew destroy` deletes it after you type its name (`shop-data`). Because `db`, `docs` keep data on it and its automated backups are on, OpsCrew first takes a Hetzner snapshot of it (skip it with `--no-snapshot`).",
    );
    // `box-2` is the user's own: destroy never deletes it.
    expect(text).not.toContain("The server `box-2`");
    expect(text).toContain(
      "- **Snapshot first (the app's server):** because automated backups are on for this server, OpsCrew takes a Hetzner snapshot of the server",
    );
    expect(text).not.toContain("because the database lives on the server");
    // Only a cache on the app's server, with its backups off: no snapshot of it.
    const off = part(runbook(appBackupsOff(splitPlan())), "## Tear it down");
    expect(off).not.toContain("Snapshot first");
    expect(off).toContain("this app keeps no database on the server and backups are off");
  });

  it("says the database stays on its server when the app moves to another provider", () => {
    const text = part(runbook(splitPlan()), "## Moving to another provider");
    expect(text.replace(/\s+/g, " ")).toContain(
      "- **The database stays on the server `data`:** the move leaves that server as it is and copies nothing of `db`; the new server joins the private network and reaches it there.",
    );
    expect(text).not.toContain("copies the database");
    expect(text).not.toContain("Maintenance window");
    expect(part(runbook(testPlan()), "## Moving to another provider")).toContain(
      "- **Maintenance window:**",
    );
  });

  it("gives an extra cloud server holding none of the app's services its line in Tear it down", () => {
    const text = part(runbook(monitoringServerPlan()), "## Tear it down");
    expect(text).toContain(
      "- **The server `monitoring`:** `opscrew destroy` deletes it after you type its name (`shop-monitoring`). Because its automated backups are on, OpsCrew first takes a Hetzner snapshot of it (skip it with `--no-snapshot`).",
    );
    expect(text).toContain("- **Snapshot first (the app's server):** because");
    // Nothing runs on another server: no other-servers table or ssh block.
    const plan = monitoringServerPlan();
    expect(part(runbook(plan), "## Components")).not.toContain("On other servers");
    expect(serverCommands(plan, ["ssh"], KEY)).not.toContain("docker compose ps");
  });

  describe("on a server the user owns, with an extra server OpsCrew created", () => {
    it("says destroy deletes the cloud server and when it snapshots it", () => {
      const text = runbook(onOwn(splitPlan()));
      const backups = part(text, "## Backups");
      expect(backups).toContain(
        "`opscrew snapshot` takes a snapshot of the app's data on the server each service runs on (`db` on `data`, `docs` on `data`, `orders` on `box-2`, the others on the app's server),",
      );
      expect(backups).toContain(
        '`opscrew destroy` deletes the server `data`, which OpsCrew created; "Tear it down" says when it takes a snapshot first.',
      );
      expect(backups).toContain("`opscrew destroy` takes no snapshot of your own servers.");
      expect(backups).not.toContain("`opscrew destroy` takes no snapshot first.");
      expect(backups).toContain(
        "You can also dump the database by hand on the server `data`, in `/srv/apps/shop`, for example:",
      );
      const teardown = part(text, "## Tear it down");
      expect(teardown).toContain("- **App data on your servers:**");
      expect(teardown).toContain(
        "- **The server `data`:** `opscrew destroy` deletes it after you type its name (`shop-data`). Because `db`, `docs` keep data on it and its automated backups are on, OpsCrew first takes a Hetzner snapshot of it (skip it with `--no-snapshot`).",
      );
      expect(text).toMatch(
        /\| Cost \| \S+ per month \([^)]*estimate from Hetzner's price list of \d{4}-\d{2}-\d{2}\) for the server `data`, which OpsCrew created; no price for your own servers, which you already pay for \|/,
      );
    });

    it("names a cloud server holding none of the app's services in Backups", () => {
      const backups = part(runbook(onOwn(monitoringServerPlan())), "## Backups");
      expect(backups).toContain("`opscrew destroy` takes no snapshot of this server.");
      expect(backups).toContain(
        '`opscrew destroy` deletes the server `monitoring`, which OpsCrew created; "Tear it down" says when it takes a snapshot first.',
      );
    });
  });

  it("leaves a single-server runbook as it was", () => {
    for (const plan of [testPlan({ domain: "shop.example.com" }), testPlan({ provider: "own" })]) {
      const text = runbook(plan);
      expect(text).not.toContain("the app's server");
      expect(text).not.toContain("On other servers");
      expect(text).not.toContain("It also deletes the extra server");
    }
    expect(runbook(testPlan({ provider: "own" }))).toContain(
      "| Cost | no server price: you already pay for this server; OpsCrew adds no server cost |",
    );
  });
});

describe("the app's server's Snapshot first follows destroy on a single server too (#431)", () => {
  const teardown = (plan: DeployPlan) => part(runbook(plan), "## Tear it down");
  const KEPT =
    "- **Snapshot first:** because the app keeps data on the server, OpsCrew takes a Hetzner snapshot of the server";

  it("takes one when MySQL is the only data, with backups off", () => {
    const text = teardown(
      withServices([{ kind: "mysql", name: "orders" }], {}, { backups: false }),
    );
    expect(text).toContain(KEPT);
    expect(text).not.toContain("keeps no database");
  });

  it("takes one when SQLite is the only data, with backups off", () => {
    const text = teardown(withSqlite(testPlan({ postgres: false, backups: false })));
    expect(text).toContain(KEPT);
    expect(text).not.toContain("keeps no database");
  });

  it("takes none for a cache alone with backups off", () => {
    const text = teardown(
      withServices([{ kind: "valkey", name: "cache" }], {}, { backups: false }),
    );
    expect(text).not.toContain("Snapshot first");
    expect(text).toContain("this app keeps no database on the server and backups are off");
  });

  it("offers none where the provider's snapshots go with the server, with backups on and no data", () => {
    const text = teardown(testPlan({ provider: "contabo", backups: true, postgres: false }));
    expect(text).not.toContain("Snapshot first");
    expect(text).toContain(
      "- **Snapshot:** this app keeps no database on the server, so OpsCrew does not offer a snapshot before cancelling",
    );
    // With data there, it offers OpsCrew's own snapshot, as before.
    expect(teardown(testPlan({ provider: "contabo", backups: true }))).toContain(
      "- **Snapshot first:** because the database lives on the server, OpsCrew offers its own snapshot of the data first,",
    );
  });
});
