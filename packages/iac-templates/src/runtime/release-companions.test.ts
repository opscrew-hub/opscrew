// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
// `app.dependsOn` (#617): the companions the release command needs, up and healthy before it runs.
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { renderDrill } from "../drill";
import { onThisComputer } from "../edge/__fixtures__/localhost";
import { renderPortainerStack } from "../portainer-target";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { withOwnDatabase } from "../workflow/__fixtures__/own-database";
import { withBuild } from "../workflow/__fixtures__/plans";
import { rollbackCommands, switchCommands } from "../workflow/switch";
import { renderCompose } from "./index";
import {
  COMPANIONS_NEW,
  companionWaitSeconds,
  releaseCompanionLines,
  releaseCompanions,
} from "./release-companions";

const NODE = { language: "node", version: "22" } as const;
const BASE = withBuild(testPlan(), "railpack", NODE);

/** `plan` with a release command that needs the companions `names`. */
function needing(plan: DeployPlan, names: readonly string[] | undefined): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    app: {
      ...plan.app,
      releaseCommand: "npm run migrate",
      ...(names === undefined ? {} : { dependsOn: names }),
    },
  });
}

const SERVER = needing(withOwnDatabase(BASE), ["pg"]);
const WITHOUT = needing(withOwnDatabase(BASE), undefined);

describe("app.dependsOn", () => {
  it("names companions and what they need themselves, in the order they start in", () => {
    const names = (plan: DeployPlan) => releaseCompanions(plan).map((each) => each.name);
    expect(names(SERVER)).toEqual(["pg"]);
    expect(names(needing(withOwnDatabase(BASE), ["indexer"]))).toEqual(["pg", "indexer"]);
    expect(names(WITHOUT)).toEqual([]);
  });

  it("starts them on a server and on this computer before the release command", () => {
    const local = switchCommands(needing(withOwnDatabase(onThisComputer(BASE)), ["pg"]), [], {
      originTls: false,
      additions: false,
      localhost: { hostname: "shop.localhost" },
    });
    for (const script of [switchCommands(SERVER, []), local]) {
      const text = script.join("\n");
      const at = (part: string) => {
        expect(text, part).toContain(part);
        return text.indexOf(part);
      };
      const order = [
        "docker compose pull",
        // One a deploy that was cut off left goes first (#622).
        "if ! release_gone; then",
        "> companion-pg.env.tmp",
        "docker compose up --no-start --no-deps $(keep_companion pg) pg",
        "chown",
        'docker compose up -d --no-deps $(keep_companion "$_companion") --wait --wait-timeout 300 "$_companion"',
        "docker compose run --rm --no-deps -T release",
        "docker compose up --no-start --no-deps indexer pg idle",
        "for _companion in pg indexer idle; do",
        `rm -f ${COMPANIONS_NEW}`,
      ].map(at);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      // A rollback without its database step runs neither.
      expect(at('if [ "$MODE" = rollback ]; then')).toBeLessThan(order[1] ?? 0);
    }
  });

  it("gives their new folders an owner, and touches no folder they don't mount", () => {
    const lines = releaseCompanionLines(SERVER).join("\n");
    expect(lines).toContain('"$_folders_of"_vol_pgdata:/f0');
    expect(lines).toContain('"$_folders_of"_vol_scratch:/f1');
    const plan = needing(
      withOwnDatabase(BASE, {
        companions: [
          ...(SERVER.companions ?? []),
          { ...SERVER.companions?.find((each) => each.name === "idle"), name: "cache" },
        ],
      }),
      ["cache"],
    );
    expect(releaseCompanionLines(plan).join("\n")).not.toContain("chown");
  });

  it("names the companion that isn't up, and says that the started ones stay", () => {
    const text = switchCommands(SERVER, []).join("\n");
    expect(text).toContain(
      "so the release command did not run and the new version was not started",
    );
    expect(text).toContain("The companions it needs (pg) go on running");
  });

  it("starts them again for a rollback's down migrations, which stop the app's companions", () => {
    const plan = DeployPlanSchema.parse({
      ...SERVER,
      app: {
        ...SERVER.app,
        releaseCommand: "npx knex migrate:latest",
        migrations: {
          tool: "knex",
          status: "npx knex migrate:list",
          down: "npx knex migrate:down",
        },
      },
    });
    const text = switchCommands(plan, []).join("\n");
    const step = text.slice(text.indexOf('what="Migrating the database down"'));
    const start = step.indexOf(
      'docker compose up -d --no-deps --no-recreate --wait --wait-timeout 300 "$_companion"',
    );
    expect(start).toBeGreaterThan(-1);
    expect(start).toBeLessThan(step.indexOf("docker compose run --rm --no-deps -T release"));
  });

  it("changes nothing for an app without it", () => {
    const text = switchCommands(WITHOUT, []).join("\n");
    expect(releaseCompanionLines(WITHOUT)).toEqual([]);
    // But for the list a deploy that failed left, when the field is gone since.
    expect(text.split("\n").filter((line) => line.includes(COMPANIONS_NEW))).toEqual([
      expect.stringMatching(/^\s*rm -f \.companions\.new$/),
    ]);
    expect(text).not.toContain("keep_companion");
    expect(text).not.toContain("The companions it needs");
    // The Compose file never says it: only the deploy's steps do.
    expect(renderCompose(SERVER).content).toBe(renderCompose(WITHOUT).content);
  });

  it("waits longer than five minutes only for a slower health check", () => {
    const slow = withOwnDatabase(BASE, {
      companions: [
        {
          ...SERVER.companions?.find((each) => each.name === "pg"),
          healthCheck: {
            command: ["pg_isready"],
            startPeriodSeconds: 600,
            intervalSeconds: 30,
            timeoutSeconds: 5,
            retries: 4,
          },
        },
      ],
    });
    expect(companionWaitSeconds(slow)).toBe(740);
    expect(companionWaitSeconds(SERVER)).toBe(300);
    expect(switchCommands(slow, []).join("\n")).toContain("--wait --wait-timeout 740");
  });

  it("refuses an old writer before the release command, and stops it only in the deploy's own step (#621)", () => {
    const text = switchCommands(SERVER, []).join("\n");
    const refuses = text.indexOf("Two at once can damage the data");
    const releases = text.indexOf("docker compose run --rm --no-deps -T release");
    const stops = text.indexOf("if ! docker stop -t 120");
    expect(refuses).toBeGreaterThan(-1);
    expect(refuses).toBeLessThan(releases);
    expect(releases).toBeLessThan(stops);
    expect(stops).toBeLessThan(text.indexOf("docker compose up --no-start --no-deps indexer"));
    const back = rollbackCommands(SERVER).join("\n");
    const again = back.indexOf("companions_back .companions.old");
    expect(again).toBeGreaterThan(-1);
    expect(again).toBeLessThan(back.indexOf("echo unchanged"));
  });

  it("keeps the old one stopping first for an app whose web process never runs twice (#623)", () => {
    const recreate = { ...SERVER.deploy, strategy: "recreate" };
    const single = DeployPlanSchema.parse({
      ...SERVER,
      app: { ...SERVER.app, single: true },
      deploy: recreate,
    });
    const other = DeployPlanSchema.parse({ ...SERVER, deploy: recreate });
    const start = switchCommands(single, []);
    // Both rules hold side by side: `app.single` changes only the strategy, not the steps.
    expect(start).toEqual(switchCommands(other, []));
    expect(rollbackCommands(single)).toEqual(rollbackCommands(other));
    const text = start.join("\n");
    const order = [
      "if ! docker stop -t 120",
      "for _companion in pg indexer idle; do",
      ' app\nnew="$(docker compose ps -aq app)"',
    ].map((part) => text.indexOf(part));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((x, y) => x - y));
    // Making the web anew starts no companion, neither forwards nor back.
    const app = [...start, ...rollbackCommands(single)]
      .flatMap((line) => line.split("\n"))
      .filter((line) => /docker compose up .* app$/.test(line));
    expect(app.length).toBeGreaterThan(1);
    for (const line of app) expect(line).toContain("--no-deps");
  });

  it("leaves an app whose companions write to no folder as it was (#621)", () => {
    const plan = withOwnDatabase(BASE, {
      companions: [{ ...SERVER.companions?.find((each) => each.name === "idle") }],
    });
    for (const lines of [switchCommands(plan, []), rollbackCommands(plan)]) {
      expect(lines.join("\n")).not.toMatch(/folder_writers|companions_back|_keep_old/);
    }
  });

  it("makes the release command wait for them in Portainer", () => {
    const base = withOwnDatabase(withBuild(portainerTestPlan(), "railpack", NODE), {
      volumes: [
        { name: "pgdata", dir: "pgdata" },
        { name: "scratch", dir: "scratch", snapshot: "none" },
      ],
    });
    const stack = (plan: DeployPlan) =>
      parse(renderPortainerStack(plan, testContext()).content).services;
    const without = stack(needing(base, undefined));
    const services = stack(needing(base, ["indexer", "pg"]));
    expect(services.release.depends_on).toEqual({
      ...without.release.depends_on,
      indexer: { condition: "service_started" },
      pg: { condition: "service_healthy" },
    });
    expect(services.indexer.depends_on.pg).toEqual({ condition: "service_healthy" });
    expect({ ...services, release: undefined }).toEqual({ ...without, release: undefined });
  });

  it("leaves a drill as it is: it runs no release command and starts the companions first", () => {
    const drill = (plan: DeployPlan) =>
      renderDrill(
        plan,
        { id: "20261226T100000Z", parts: ["vol_pgdata"] },
        { image: `ghcr.io/acme/shop@sha256:${"d".repeat(64)}`, env: { app: "", services: {} } },
      );
    expect(drill(SERVER)).toEqual(drill(WITHOUT));
  });
});
