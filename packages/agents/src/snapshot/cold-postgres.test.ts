import { spawnSync } from "node:child_process";
import { IMAGES, shellQuote } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { stagingPlan } from "./__fixtures__/world";
import { coldPostgresPlan, coldPostgresScript, coldReceipt } from "./cold-postgres";
import type { ScriptHost } from "./hosts";

const ID = "20270101T080000Z";
const GENERATION = "a".repeat(64);
const MACHINE = "b".repeat(64);
const COMPOSE = "c".repeat(64);
const ARCHIVE = "d".repeat(64);
const TODAY = IMAGES.pgvector.ref;
/** pgvector as 0.2.17 and earlier releases pinned it. */
const EARLIER =
  "pgvector/pgvector:0.8.7-pg17-trixie@sha256:89947206f52eac3a9df9b663df7e76987cbdc623be6576b3a524953d568700d7";

function migratedPlan(): DeployPlan {
  const source = stagingPlan([{ kind: "postgres", name: "db" }]);
  return DeployPlanSchema.parse({
    ...source,
    services: source.services.map((service) => ({
      ...service,
      version: "17",
      options: { logins: "separate", extensions: ["vector"] },
    })),
    deployment: { ...source.deployment, postgresDataGenerations: { db: GENERATION } },
  });
}

/**
 * A replacement server whose `compose.yaml` runs `image` for the database. It runs the command's own
 * check of that image; the folders and checksums it reads besides are as a fresh server has them.
 */
function freshServer(image: string): ScriptHost {
  return {
    server: "app",
    name: "the app's server",
    where: "on the app's server",
    audit: "app",
    local: false,
    async run(command) {
      const check = command
        .split("\n")
        .filter((line) => line.includes("docker compose config --images"));
      expect(check).toHaveLength(1);
      const ran = spawnSync(
        "sh",
        ["-euc", `docker() { printf '%s\\n' ${shellQuote(image)}; }\n${check.join("\n")}`],
        { encoding: "utf8" },
      );
      if (ran.status !== 0) return { exitCode: ran.status ?? 1, stdout: "", stderr: ran.stderr };
      const stdout = `${ran.stdout}absent ${MACHINE} ${COMPOSE} ${ARCHIVE}\n`;
      return { exitCode: 0, stdout, stderr: "" };
    },
  };
}

describe("the image of a cold restore (124)", () => {
  const plan = migratedPlan();
  const today = {
    service: "db",
    generation: GENERATION,
    machine: MACHINE,
    compose: COMPOSE,
    archive: ARCHIVE,
  };

  it("restores with this release's image, with nothing new in what the user approves", async () => {
    const cold = await coldPostgresPlan(freshServer(TODAY), plan, "db", ID);
    expect(cold).toEqual(today);
    expect(coldPostgresScript(plan, ID, today)).toContain(`docker pull -q ${shellQuote(TODAY)}`);
  });

  it("restores with the image of an earlier release that the app's Compose file has", async () => {
    const cold = await coldPostgresPlan(freshServer(EARLIER), plan, "db", ID);
    expect(cold).toEqual({ ...today, image: EARLIER });
    if (!cold) throw new Error("No cold restore was planned.");
    const script = coldPostgresScript(plan, ID, cold);
    expect(script.split(shellQuote(EARLIER))).toHaveLength(4);
    expect(script).not.toContain(TODAY);
    expect(script).toContain(coldReceipt(ID, cold));
  });

  it("takes one image by its digest, whatever tag the file has", async () => {
    const other = (ref: string) => ref.replace(/:[^:@]+@/, ":pg17@");
    expect(await coldPostgresPlan(freshServer(other(TODAY)), plan, "db", ID)).toEqual(today);
    expect(await coldPostgresPlan(freshServer(other(EARLIER)), plan, "db", ID)).toEqual({
      ...today,
      image: EARLIER,
    });
  });

  it("refuses an image that no release pinned", async () => {
    const unknown = `pgvector/pgvector:0.8.7-pg17-trixie@sha256:${"e".repeat(64)}`;
    for (const image of [unknown, IMAGES.postgres.ref, "pgvector/pgvector:1.0.0-pg17-trixie", ""])
      await expect(coldPostgresPlan(freshServer(image), plan, "db", ID)).rejects.toThrow(
        /Could not verify the replacement server/,
      );
    expect(() => coldPostgresScript(plan, ID, { ...today, image: unknown })).toThrow(
      /Could not verify the replacement server/,
    );
  });
});
