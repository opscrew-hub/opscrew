// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell and GitHub Actions syntax, not JavaScript templates.
/**
 * The release command on AWS EC2 with Compose (feature 104, FR-10412): the start script's lines run
 * here in `sh` and Python with a fake Docker, whose "container" really runs what it is given, so the
 * output is cleaned as in the app's image.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AwsTargetSchema, type DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { withPlan } from "./__fixtures__/plans";
import { fakeBin, runSh, shWorks, write } from "./__fixtures__/sh";
import { renderWorkflowFiles } from "./index";
import { MAX_RUN_LENGTH } from "./long-runs";
import { hasManagedRelease, managedReleaseCommands } from "./managed-release";
import { switchCommands } from "./switch";

const COMMAND = "bin/migrate --now";
const onEc2 = (plan: DeployPlan): DeployPlan => ({
  ...plan,
  target: AwsTargetSchema.parse({
    provider: "aws",
    mode: "aws-managed",
    preset: "lean",
    region: "eu-central-1",
    compute: "ec2-compose",
    components: {
      compute: { service: "ec2-compose", config: {}, monthlyCostUsd: 12, why: "fixture" },
    },
  }),
});
const own = withPlan(testPlan(), { releaseCommand: COMMAND });
const plan = onEc2(own);
const START = "if ! python3 - <<'OPSCREW_RELEASE'";

describe("the release command on EC2 with Compose", () => {
  it("is run by the program there alone, in the same place of the start script", () => {
    const old = "docker compose run --rm --no-deps -T release < /dev/null > ";
    const before = switchCommands(own, []);
    expect(before).not.toContain(START);
    expect(before.filter((line) => line.includes(old))).toHaveLength(1);
    const now = switchCommands(plan, []);
    expect(now.filter((line) => line.includes(old))).toEqual([]);
    const lines = managedReleaseCommands(plan, COMMAND);
    const at = now.indexOf(START);
    expect(now.slice(at, at + lines.length)).toEqual(lines);
    const place = before.findIndex((line) => line.includes(old));
    expect(now[at - 1]).toBe(before[place - 1]);
    expect(now[at + lines.length]).toBe("  _release_ran=true");
    expect(now[at + lines.length]).toBe(before[place + 4]);
    // An app without a release command has nothing of it.
    expect(switchCommands(onEc2(testPlan()), [])).not.toContain(START);
    expect(hasManagedRelease(own)).toBe(false);
  });

  it("fits in the deploy's files, which GitHub takes", () => {
    const files = renderWorkflowFiles(plan, testContext());
    const having = files.filter(({ content }) => content.includes(START));
    expect(having.length).toBeGreaterThan(0);
    const workflow = files.find(({ path }) => path === plan.cicd.workflowPath);
    const { jobs } = parse(workflow?.content ?? "") as {
      jobs: Record<string, { steps?: { run?: string }[] }>;
    };
    for (const { steps = [] } of Object.values(jobs))
      for (const { run = "" } of steps) expect(run.length).toBeLessThanOrEqual(MAX_RUN_LENGTH);
  });

  it("keeps the connection open while the command is silent", () => {
    const text = (one: DeployPlan) =>
      renderWorkflowFiles(one, testContext()).find(({ path }) => path === one.cicd.workflowPath)
        ?.content ?? "";
    const options = text(plan).match(/ssh_opts=\(.*/g) ?? [];
    expect(options.length).toBeGreaterThan(0);
    for (const one of options) expect(one).toMatch(/ -o ServerAliveInterval=30\)$/);
    expect(text(own)).not.toContain("ServerAliveInterval");
    expect(text(onEc2(testPlan()))).not.toContain("ServerAliveInterval");
  });

  const python = spawnSync("python3", ["-c", "import sys; sys.exit(sys.version_info < (3, 8))"]);
  const skip = python.status !== 0 || !shWorks();

  /** Runs the lines in an app's folder on a server where `migrate` is the app's own command. */
  const run = (
    migrate: string,
    o: {
      minutes?: number;
      bare?: boolean;
      cancelled?: boolean;
      /** What `ss` prints of the run's connection, in shell; without it nothing came over SSH. */
      connection?: string;
    } = {},
  ) => {
    const work = mkdtempSync(join(process.env.OPSCREW_TEST_TMP ?? tmpdir(), "ec2-release-"));
    try {
      fakeBin(work, {
        docker: `#!/bin/sh
printf '%s\\n' "$*" | head -n 1 >> "$WORK/calls"
case "$1 $2" in
  "container inspect") if [ -f "$WORK/left" ]; then echo 0ld; else exit 1; fi ;;
  "image inspect") echo '["docker-entrypoint.sh"]' ;;
  "run --rm") exit ${o.bare === true ? 127 : 0} ;;
  "compose run")
    . "$WORK/shop/app.env"; . "$WORK/shop/release.db.env"
    export DATABASE_URL API_KEY NODE_ENV MIGRATOR
    while [ "$1" != --entrypoint ]; do shift; done
    first="$2"; shift 3
    exec "$first" "$@" ;;
esac`,
        "docker-entrypoint.sh":
          '#!/bin/sh\necho "entrypoint $*"\n[ "$1" = bin/migrate ] && shift\nexec migrate "$@"',
        migrate: `#!/bin/sh\n${migrate}`,
        ...(o.connection === undefined
          ? {}
          : { ss: `#!/bin/sh\necho "$*" >> "$WORK/looked"\n${o.connection}` }),
      });
      write(
        `${work}/shop/app.env`,
        "API_KEY='k3y for tests'\nDATABASE_URL=postgres://shop:passw0rd@db:5432/shop\nNODE_ENV=production\n",
      );
      write(`${work}/shop/release.db.env`, "MIGRATOR=the-owners-login\n");
      const env = [{ name: "NODE_ENV", secret: false }] as DeployPlan["app"]["env"];
      const lines = managedReleaseCommands({ ...plan, app: { ...plan.app, env } }, COMMAND).map(
        (line) =>
          line === "MINUTES = 30"
            ? `MINUTES = ${o.minutes ?? 30}`
            : line === "GONE = 2"
              ? "GONE = 0.05"
              : line,
      );
      const script = [`cd "$WORK/shop"`, 'export APP_IMAGE="$1"', ...lines, "echo goes on"];
      write(`${work}/left`, "");
      const image = "ghcr.io/acme/shop@sha256:new";
      // A cancelled run closes the connection, so nobody reads what the script prints.
      const inner = "script.sh";
      const came = o.connection === undefined ? "" : "203.0.113.7 50514 10.0.0.5 22";
      const server = { WORK: work, SSH_CONNECTION: came };
      write(`${work}/${inner}`, `${[...script, 'echo yes > "$WORK/went-on"'].join("\n")}\n`);
      const ran = o.cancelled
        ? runSh([`sh "$WORK/${inner}" "$1" 2>&1 | true`, "sleep 2"], [image], server)
        : runSh(script, [image], server);
      return {
        ...ran,
        wentOn: existsSync(`${work}/went-on`),
        calls: readFileSync(`${work}/calls`, "utf8").split("\n"),
        log: readFileSync(`${work}/shop/release.log`, "utf8"),
        looked: existsSync(`${work}/looked`)
          ? readFileSync(`${work}/looked`, "utf8").trim().split("\n")
          : [],
      };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  };

  it.skipIf(skip)("runs it once in the new image, then the deploy goes on", () => {
    const ran = run("echo done with $API_KEY");
    expect(ran.stdout).toBe("The release command (app.releaseCommand) finished.\ngoes on");
    expect(ran.status).toBe(0);
    expect(ran.log).toContain("entrypoint bin/migrate --now\ndone with ***\n");
    // One that a cancelled deploy left there ends first, and its name lets no second one start.
    expect(ran.calls.slice(0, 3)).toEqual([
      "container inspect --format {{.Id}} opscrew-release-shop",
      "wait 0ld",
      "rm --force 0ld",
    ]);
    // Once it ended, the name can be the next deploy's: nothing is removed by it.
    expect(ran.calls).not.toContain("rm --force opscrew-release-shop");
    const started = ran.calls.filter((call) => call.startsWith("compose run"));
    expect(started).toHaveLength(1);
    expect(started[0]).toMatch(
      /^compose run --rm --no-deps -T --name opscrew-release-shop --entrypoint sh release -c /,
    );
  });

  it.skipIf(skip)("ends the deploy with its last lines, without secrets, when it fails", () => {
    const ran = run(
      'echo "$API_KEY, $DATABASE_URL and $MIGRATOR in $NODE_ENV"; echo "DETAIL: Failing row contains (7, Ann)." >&2; exit 4',
    );
    expect(ran.status).toBe(1);
    expect(ran.output).toContain(
      "***, *** and *** in production\nDETAIL: Failing row contains (***)",
    );
    expect(ran.output).toContain("ended with status 4. All it wrote is on the server, in ");
    expect(ran.output).toContain(
      "The new version was not started, and what ran before it still runs.",
    );
    expect(ran.output).not.toContain("goes on");
    expect(`${ran.output}${ran.log}`).not.toMatch(/k3y|passw0rd|owners-login|Ann/);
  });

  it.skipIf(skip)("stops one that takes too long", () => {
    const ran = run("echo begins; exec sleep 20", { minutes: 0.05 });
    expect(ran.status).toBe(1);
    expect(ran.output).toContain("so it was stopped.");
    expect(ran.calls.at(-2)).toBe("rm --force opscrew-release-shop");
    expect(ran.output).not.toContain("goes on");
  });

  it.skipIf(skip)("starts no new version after the run on GitHub was cancelled", () => {
    const ran = run("sleep 1; echo changed the database", { cancelled: true });
    expect(ran.log).toContain("changed the database\nopscrew-release ended 0\n");
    expect(ran.wentOn).toBe(false);
  });

  const row = (unanswered: number, state = "ESTAB") =>
    `echo "${state} 0 ${unanswered} 10.0.0.5:22 203.0.113.7:50514"`;

  it.skipIf(skip).each([
    ["never answers", row(36)],
    ["is gone", ":"],
    ["is closing", row(0, "CLOSE-WAIT")],
  ])("starts no new version when the run's connection %s", (_what, connection) => {
    const ran = run("echo changed the database", { connection });
    expect(ran.log).toContain("opscrew-release ended 0\n");
    expect(ran.output).toContain("so the new version was not started");
    expect(ran.output).not.toContain("goes on");
    expect(ran.status).toBe(1);
  });

  it.skipIf(skip).each([
    [
      "answers after a while",
      `if [ "$(wc -l < "$WORK/looked")" -lt 3 ]; then ${row(36)}; else ${row(0)}; fi`,
      3,
    ],
    ["can't be looked at", "exit 1", 1],
  ])("goes on when the run's connection %s", (_what, connection, looks) => {
    const ran = run("true", { connection });
    expect(ran.output).toContain("goes on");
    expect(ran.looked).toEqual(Array(looks).fill("-Htn sport = :22 and dport = :50514"));
  });

  it.skipIf(skip)("shows nothing of an image that can't clean it", () => {
    const ran = run("echo $API_KEY; exit 1", { bare: true });
    expect(ran.status).toBe(1);
    expect(ran.output).toContain("has no shell with awk");
    expect(ran.output).not.toContain("k3y");
  });
});
