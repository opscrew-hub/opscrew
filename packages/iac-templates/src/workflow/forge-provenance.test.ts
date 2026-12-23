// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash and Actions syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { homePlan, noWebCommandPlan, testContext, testPlan } from "../__fixtures__/plans";
import { garageStoragePlan } from "../catalog/__fixtures__/plans";
import { previewPlan } from "../previews/__fixtures__/plans";
import { nativePlan } from "./__fixtures__/native-servers";
import { inEnvironment, ofApp, serverPlan, splitPlan, withBuild } from "./__fixtures__/plans";
import { renderWorkflow } from "./index";
import { renderPreviewWorkflow } from "./preview";

/** Rollback and promotion on Forgejo and Gitea, whose workflows ask their own instance (102). */

const PLATFORMS = ["forgejo-actions", "gitea-actions"] as const;
type Platform = (typeof PLATFORMS)[number];
const HOST = "git.example.com:3000";
const PROMOTE = { from: "promote", source: "staging" } as const;

const on = (
  plan: DeployPlan,
  provider: Platform,
  cicd: Record<string, unknown> = {},
): DeployPlan => {
  const { workflowPath: _path, registry: _registry, ...kept } = plan.cicd;
  return DeployPlanSchema.parse({ ...plan, cicd: { ...kept, provider, host: HOST, ...cicd } });
};
const ctx = { ...testContext(), builderBranch: "main" };

const SHAPES: readonly (readonly [string, DeployPlan])[] = [
  ["a cloud server", serverPlan()],
  ["an ARM64 server of the user's own", testPlan({ provider: "own", arch: "arm64" })],
  ["staging", inEnvironment(serverPlan(), { name: "staging" })],
  ["a promoted environment", inEnvironment(serverPlan(), { deploySource: PROMOTE })],
  ["a further app", ofApp(serverPlan(), "docs")],
  ["the server's runner", inEnvironment(serverPlan(), { runner: "server" })],
  [
    "a runner machine that builds",
    inEnvironment(serverPlan(), {
      runner: "host",
      runnerHost: { name: "builder", arch: "amd64" },
      build: "runner",
    }),
  ],
  ["several servers", splitPlan()],
  ["a server at home", homePlan({ runner: "host" })],
  ["a storage server", garageStoragePlan({ dir: "/mnt/files", mount: true })],
  ["no web process", noWebCommandPlan("python -m bot.health")],
  ["a native game", nativePlan("hetzner")],
  ["Buildpacks", withBuild(serverPlan(), "buildpacks")],
  ["Railpack", withBuild(serverPlan(), "railpack")],
  [
    "canary releases",
    DeployPlanSchema.parse({ ...serverPlan(), scaling: { canary: { enabled: true } } }),
  ],
  [
    "scheduled snapshots and restore drills",
    DeployPlanSchema.parse({
      ...serverPlan(),
      snapshots: { ...serverPlan().snapshots, schedule: {}, drills: { schedule: "weekly" } },
    }),
  ],
];

describe.each(PLATFORMS)("every workflow on %s", (provider) => {
  it.each(SHAPES)("never calls GitHub's API or its command line: %s", (_, shape) => {
    const plan = on(shape, provider);
    for (const rendered of [
      plan,
      // An older plan, from before the schema refused these.
      {
        ...plan,
        supplyChain: { sign: true },
        cicd: { ...plan.cicd, deployTags: { enabled: true, release: true } },
      },
    ]) {
      const { content } = renderWorkflow(rendered, ctx);
      expect(content).not.toMatch(/\bgh |GH_TOKEN|api\.github\.com|cosign|actions\.github/);
      // Tool downloads name github.com; no address of the repository or of a run does.
      expect(content).not.toMatch(/https:\/\/github\\?\.com\/[($]/);
    }
  });

  it("has no preview workflow", () => {
    const plan = previewPlan();
    expect(() =>
      renderPreviewWorkflow({ ...plan, cicd: { ...plan.cicd, provider } }, testContext()),
    ).toThrow("previews work only for a repository on GitHub or GitLab");
  });

  it("refuses an instance's address that is no host name", () => {
    for (const cicd of [{ host: "git.example.com$(id)" }, { registryHost: 'a"b' }]) {
      expect(() => renderWorkflow(on(serverPlan(), provider, cicd), ctx)).toThrow(
        "is not a host name",
      );
    }
  });
});

const works = (command: string, args: string[]) => spawnSync(command, args).status === 0;
const RUNS = works("bash", ["-c", "exit 0"]) && works("jq", ["--version"]);

const DIGEST = `sha256:${"b".repeat(64)}`;
const COMMIT = "c".repeat(40);
const TOKEN = fakeSecret("github-token");
const RUN = `https://${HOST}/Acme/Shop/actions/runs/4242/attempts/1`;

/** The run's record as each platform's API answers it, for `event` on `ref`. */
const RECORDS: Record<Platform, (event: string, ref: string, repo?: string) => object> = {
  "forgejo-actions": (event, ref, repo = "Acme/Shop") => ({
    id: 4242,
    index_in_repo: 7,
    // Forgejo leaves this empty for a run started by hand.
    event: event === "workflow_dispatch" ? "" : event,
    trigger_event: event,
    prettyref: ref.replace(/^refs\/[^/]+\//, ""),
    commit_sha: COMMIT,
    event_payload: JSON.stringify({ ref, commits: [{ message: "a fix\nwith two lines" }] }),
    repository: { full_name: repo },
  }),
  "gitea-actions": (event, ref, repo = "Acme/Shop") => ({
    id: 4242,
    run_number: 7,
    event,
    ...(ref.startsWith("refs/heads/") ? { head_branch: ref.slice("refs/heads/".length) } : {}),
    head_sha: COMMIT,
    path: `opscrew-deploy.yml@${ref}`,
    repository: { full_name: repo },
  }),
};

describe.each([
  ["forgejo-actions", "Forgejo 12.0"],
  ["gitea-actions", "Gitea 1.25"],
] as const)("the check of a rollback's image on %s", { timeout: 180_000 }, (provider, version) => {
  const work = mkdtempSync(join(tmpdir(), "opscrew-forge-provenance-")).replaceAll("\\", "/");
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  type Step = { id?: string; name?: string; run?: string; env?: Record<string, string> };
  const verify = (plan: DeployPlan) =>
    parse(renderWorkflow(plan, ctx).content).jobs.verify as {
      permissions: Record<string, string>;
      steps: Step[];
    };
  const plan = on(serverPlan(), provider);
  const step = verify(plan).steps.find((s) => s.id === "provenance");
  const record = RECORDS[provider];

  const FAKES = [
    "docker() {",
    '  case "$4" in',
    `    ${HOST}/acme/shop@$DIGEST) printf '%s\\n' "$PROVENANCE" ;;`,
    `    ${HOST}/acme/shop:*) printf '%s' "$DIGEST" ;;`,
    '    *) echo "unexpected docker call" >&2; return 1 ;;',
    "  esac",
    "}",
    "curl() {",
    '  printf \'%s\\n\' "$*" > "$WORK/curl-args"',
    '  cat > "$WORK/curl-stdin"',
    '  [[ -n "$RECORD" ]] || { echo "curl: (22) 404" >&2; return 22; }',
    "  printf '%s' \"$RECORD\"",
    "}",
    'gh() { echo "gh is not here" >&2; return 1; }',
  ].join("\n");

  function check(o: { record?: object | string; builder?: string; tag?: string } = {}) {
    for (const file of ["output", "summary", "curl-args", "curl-stdin"]) {
      writeFileSync(join(work, file), "");
    }
    writeFileSync(join(work, "step.sh"), `${FAKES}\n${step?.run}`);
    const answer = o.record ?? record("push", "refs/heads/main");
    const result = spawnSync("bash", [`${work}/step.sh`], {
      encoding: "utf8",
      env: {
        ...process.env,
        LC_ALL: "C",
        WORK: work,
        GITHUB_REPOSITORY: "Acme/Shop",
        GITHUB_OUTPUT: `${work}/output`,
        GITHUB_STEP_SUMMARY: `${work}/summary`,
        JOB_TOKEN: TOKEN,
        DIGEST,
        TAG: o.tag ?? COMMIT,
        BUILD_BRANCH: "main",
        PROVENANCE: JSON.stringify({
          SLSA: { runDetails: { builder: { id: o.builder ?? RUN } } },
        }),
        RECORD: typeof answer === "string" ? answer : JSON.stringify(answer),
      },
    });
    const read = (file: string) => readFileSync(join(work, file), "utf8");
    return {
      status: result.status,
      out: `${result.stdout}${result.stderr}`,
      output: read("output"),
      args: read("curl-args").trim(),
      stdin: read("curl-stdin"),
    };
  }

  it("gives the step the job's token and the branch that builds, and asks for no signature", () => {
    expect(step?.env).toEqual({
      DIGEST: "${{ inputs.digest || needs.changes.outputs.digest }}",
      TAG: "${{ inputs.tag }}",
      BUILD_BRANCH: "main",
      JOB_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
    });
    expect(verify(plan).permissions).toEqual({ actions: "read", packages: "read" });
    const promoted = verify(on(inEnvironment(serverPlan(), { deploySource: PROMOTE }), provider));
    expect(promoted.steps.map((s) => s.name)).toEqual(verify(plan).steps.map((s) => s.name));
  });

  it("asks the plan's instance and its registry, Codeberg or gitea.com without a host", () => {
    const own = step?.run ?? "";
    expect(own).toContain(`name="${HOST}/\${GITHUB_REPOSITORY,,}"`);
    expect(own).toContain("=~ ^https://git\\.example\\.com:3000/");
    const elsewhere = verify(on(serverPlan(), provider, { registryHost: "packages.example.com" }));
    const script = elsewhere.steps.find((s) => s.id === "provenance")?.run;
    expect(script).toContain('name="packages.example.com/${GITHUB_REPOSITORY,,}"');
    expect(script).toContain(`"https://${HOST}/api/v1/repos/`);
    const { host: _host, ...cicd } = plan.cicd;
    const hosted = verify(DeployPlanSchema.parse({ ...plan, cicd }));
    const hub = provider === "forgejo-actions" ? "codeberg.org" : "gitea.com";
    expect(hosted.steps.find((s) => s.id === "provenance")?.run).toContain(
      `"https://${hub}/api/v1/repos/$GITHUB_REPOSITORY/actions/runs/$run_id"`,
    );
  });

  it.skipIf(!RUNS)("passes a push's build and one started by hand (needs jq)", () => {
    for (const event of ["push", "workflow_dispatch"]) {
      const result = check({ record: record(event, "refs/heads/main") });
      expect(result.status, result.out).toBe(0);
      expect(result.output).toBe(
        `image=${HOST}/acme/shop@${DIGEST}\ntag=${HOST}/acme/shop:${COMMIT}\n`,
      );
    }
    // A digest alone takes its build's commit tag.
    expect(check({ tag: "" }).output).toContain(`tag=${HOST}/acme/shop:${COMMIT}\n`);
  });

  it.skipIf(!RUNS)(
    "sends the token only on standard input, and follows no redirect (needs jq)",
    () => {
      const { args, stdin, out } = check();
      expect(args).toBe(
        `-q -fsS --proto =https --max-time 60 -H @- https://${HOST}/api/v1/repos/Acme/Shop/actions/runs/4242`,
      );
      expect(stdin).toBe(`Authorization: token ${TOKEN}\n`);
      expect(out).not.toContain(TOKEN);
    },
  );

  it.skipIf(!RUNS)(
    "names the version needed when the instance gives no full record (needs jq)",
    () => {
      const full = record("push", "refs/heads/main") as Record<string, unknown>;
      const { repository: _repository, ...unnamed } = full;
      for (const answer of [
        "",
        "<html>Moved</html>",
        "{}",
        "null",
        "[]",
        unnamed,
        { ...full, event: null, trigger_event: null },
        { ...full, head_sha: "", commit_sha: "" },
      ]) {
        const result = check({ record: answer });
        expect(result.status, JSON.stringify(answer)).toBe(1);
        expect(result.out).toContain(
          `::error::${HOST} gave no full record of the run 4242 in this repository`,
        );
        expect(result.out).toContain(`which needs ${version} or later: update the instance`);
        expect(result.output).toBe("");
      }
    },
  );

  it.skipIf(!RUNS)("refuses every other build, as on GitHub (needs jq)", () => {
    // Gitea 1.25 and 1.26 record a scheduled run as a `push`, so only later ones refuse it.
    const refusals: [Parameters<typeof check>[0], string][] = [
      [{ record: record("pull_request", "refs/heads/main") }, "built by a pull_request run"],
      [{ record: record("schedule", "refs/heads/main") }, "built by a schedule run"],
      [{ record: record("push", "refs/heads/feature") }, "from the branch feature, not from main"],
      [{ record: record("push", "refs/tags/main") }, "from the branch (no branch), not from main"],
      [{ record: record("push", "refs/heads/main", "eve/shop") }, "from the commits of eve/shop"],
      [{ tag: "d".repeat(40) }, "is not a commit tag of the image's build"],
    ];
    for (const [input, message] of refusals) {
      const result = check(input);
      expect(result.status, message).toBe(1);
      expect(result.out).toContain(message);
      expect(result.output).toBe("");
    }
  });

  it.skipIf(!RUNS)("asks nothing about a run of another server or repository (needs jq)", () => {
    for (const [builder, message] of [
      [
        "https://github.com/Acme/Shop/actions/runs/4242/attempts/1",
        "does not name one Actions run",
      ],
      ["https://gitXexample.com:3000/Acme/Shop/actions/runs/4242/attempts/1", "does not name one"],
      [`https://${HOST}/eve/shop/actions/runs/4242/attempts/1`, "built by a run of eve/shop"],
    ] as const) {
      const result = check({ builder });
      expect(result.status, builder).toBe(1);
      expect(result.out).toContain(message);
      expect(result.args).toBe("");
    }
  });
});
