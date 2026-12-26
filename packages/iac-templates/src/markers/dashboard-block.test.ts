// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Bitbucket Pipelines syntax, not JavaScript templates.
import { createHash } from "node:crypto";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { bitbucketEnvironmentName, renderBitbucketPipeline } from "../workflow/bitbucket-pipelines";
import { DASHBOARD_ENVIRONMENT, joinDashboardBlock, splitDashboardBlock } from "./dashboard-block";
import { classifyCopy, contentDigest, parseMarker, stampMarker, TEMPLATE_REVISIONS } from "./index";

const step = (name: string, more: string[] = []) => [
  `    ${name}:`,
  "      - variables:",
  "          - name: OPSCREW_JOB_INPUT",
  "      - step:",
  "          name: Plan # a comment",
  "          image: node:24-alpine",
  "          deployment: opscrew-cloud",
  ...more,
  "          script:",
  '            - echo "it\'s here"',
];
const PLAN = `${step("opscrew-cloud-plan").join("\n")}\n`;

/** The block with the digest a dashboard would write for `text`. */
const marked = (text: string, digest = createHash("sha256").update(text).digest("hex")) =>
  `    # opscrew-dashboard: begin v1 sha256=${digest}\n${text}    # opscrew-dashboard: end\n`;

const plan = DeployPlanSchema.parse({
  ...testPlan({ domain: "shop.example.com" }),
  cicd: { provider: "bitbucket-pipelines", registry: "bitbucket-packages", branch: "main" },
});
const rendered = () =>
  renderBitbucketPipeline(plan, {
    ...testContext(),
    pinnedTarget: { host: "198.51.100.10", knownHosts: "198.51.100.10 ssh-ed25519 AAAA" },
  });
const own = () =>
  stampMarker(
    {
      ...rendered(),
      template: { id: "bitbucket-deploy", revision: TEMPLATE_REVISIONS["bitbucket-deploy"] },
    },
    "0.2.18",
  ).content;
/** OpsCrew's part without a `custom:` of its own, as a LinuxGSM game has it. */
const NATIVE =
  "image: alpine\npipelines:\n  branches:\n    main:\n      - step:\n          script:\n            - 'true'\n";

const problemOf = (text: string) => {
  const split = splitDashboardBlock(text);
  return split.problem;
};

describe("the dashboard's pipelines in bitbucket-pipelines.yml (#638)", () => {
  it("leaves a file without marks alone", () => {
    expect(splitDashboardBlock(own())).toEqual({ own: own() });
    expect(contentDigest(own())).toBe(parseMarker(own())?.digest);
  });

  it("splits the file and joins it again byte for byte", () => {
    const file = own() + marked(PLAN);
    const split = splitDashboardBlock(file);
    if (split.problem !== undefined || split.block === undefined) throw new Error(split.problem);
    expect(split.own).toBe(own());
    expect(split.block).toEqual({ text: PLAN, pipelines: ["opscrew-cloud-plan"] });
    expect(joinDashboardBlock(split.own, split.block)).toBe(file);
    const { pipelines } = parse(file) as { pipelines: { custom: Record<string, unknown> } };
    expect(Object.keys(pipelines.custom)).toEqual(["rollback", "opscrew-cloud-plan"]);
    // A checkout with CRLF line ends is the same part.
    expect(splitDashboardBlock(file.replaceAll("\n", "\r\n"))).toEqual(split);
  });

  it("follows OpsCrew's part when that has no custom pipelines, or has them again", () => {
    const headed = `  custom:\n${PLAN}`;
    const native = NATIVE + marked(headed);
    const split = splitDashboardBlock(native);
    if (split.problem !== undefined || split.block === undefined) throw new Error(split.problem);
    expect(joinDashboardBlock(split.own, split.block)).toBe(native);
    const moved = joinDashboardBlock(own(), split.block);
    expect(moved).toBe(own() + marked(PLAN));
    const back = splitDashboardBlock(moved);
    if (back.problem !== undefined || back.block === undefined) throw new Error(back.problem);
    expect(joinDashboardBlock(NATIVE, back.block)).toBe(native);
    expect(problemOf(NATIVE + marked(PLAN))).toBe("it doesn't fit the pipelines above it");
    expect(problemOf(own() + marked(headed))).toBe("it doesn't fit the pipelines above it");
  });

  it("keeps OpsCrew's own marker valid, and calls a changed part an edit", () => {
    const file = own() + marked(PLAN);
    expect(contentDigest(file)).toBe(contentDigest(own()));
    expect(classifyCopy(file, own())).toBe("recognized");
    expect(classifyCopy(file.replace("it's here", "it was here"), own())).toBe("edited");
    // In any other generated file the marks hide nothing.
    const other = stampMarker(
      { path: "x.yml", content: NATIVE, template: { id: "gitlab-deploy", revision: 1 } },
      "0.2.18",
    ).content;
    expect(classifyCopy(`${other}${marked(`  custom:\n${PLAN}`)}`, other)).toBe("edited");
  });

  it("names what is wrong with the marks", () => {
    const digest = "0".repeat(64);
    expect(problemOf(own() + marked(PLAN, digest))).toBe("it isn't what the dashboard wrote");
    expect(problemOf(`${own()}${marked(PLAN)}extra: 1\n`)).toBe(
      "something comes after its end mark",
    );
    expect(problemOf(`${own()}${marked(PLAN)}${marked(PLAN)}`)).toBe(
      "something comes after its end mark",
    );
    expect(problemOf((own() + marked(PLAN)).replace(/ {4}# opscrew-dashboard: end\n/, ""))).toBe(
      "its end mark is missing",
    );
    expect(problemOf((own() + marked(PLAN)).replace("begin v1", "begin v2"))).toBe(
      "a newer dashboard wrote it: update OpsCrew first",
    );
    expect(problemOf(`${own()}# Opscrew-Dashboard: begin\n`)).toBe(
      "its first mark isn't one OpsCrew knows",
    );
    const split = splitDashboardBlock(own() + marked(PLAN, digest));
    expect(split).toMatchObject({ line: own().split("\n").length });
  });

  it("refuses a part that reaches out of itself, even with a digest that fits", () => {
    const cases: [string, string][] = [
      [`${step("rollback").join("\n")}\n`, "a pipeline's name isn't one of the dashboard's"],
      [`${PLAN}${PLAN}`, "it isn't valid YAML"],
      [
        `${step("opscrew-cloud-Plan").join("\n")}\n`,
        "a pipeline's name isn't one of the dashboard's",
      ],
      [`${PLAN}  branches:\n    main: []\n`, "a line is indented by fewer than four spaces"],
      [`${PLAN}definitions:\n    x: 1\n`, "a line is indented by fewer than four spaces"],
      [
        PLAN.replace("deployment: opscrew-cloud", "deployment: opscrew-production"),
        `a step deploys to an environment other than ${DASHBOARD_ENVIRONMENT}`,
      ],
      [PLAN.replace("          image: node:24-alpine\n", ""), "a step names no image of its own"],
      [
        PLAN.replace("name: Plan", "name: &a Plan"),
        "it has an anchor, an alias, a tag or a merge key",
      ],
      [
        PLAN.replace("name: Plan", "name: !!str Plan"),
        "it has an anchor, an alias, a tag or a merge key",
      ],
      [
        PLAN.replace("name: Plan", "<<: {name: Plan}\n          size: 1x"),
        "it has an anchor, an alias, a tag or a merge key",
      ],
      [
        PLAN.replace("it's here", "${{ TOKEN }}"),
        "it has ${{ }}, which Bitbucket replaces before it reads the file",
      ],
      [PLAN.replace("name: Plan", "name:\tPlan"), "it has a tab"],
      // Line breaks for some YAML readers only, and a control character: here inside a comment.
      ...["\r", "\u0085", "\u2028", "\u2029", "\u0000"].map((character): [string, string] => [
        PLAN.replace("# a comment", `# a comment${character}  branches: {main: []}`),
        "it has a control character, or a line break other than a newline",
      ]),
      ["    # nothing\n", "it has no pipeline"],
      ["    opscrew-cloud-plan: yes\n", "a pipeline isn't a list of steps"],
      [
        Array.from({ length: 41 }, (_, i) => `${step(`opscrew-cloud-${i}`).join("\n")}\n`).join(""),
        "it has more than 40 pipelines",
      ],
      [`${PLAN}    # ${"x".repeat(64 * 1024)}\n`, "it is larger than 64 KiB"],
    ];
    for (const [text, problem] of cases) {
      expect(problemOf(own() + marked(text)), text.slice(0, 200)).toBe(problem);
    }
  });

  it("finds steps inside a stage and a parallel group", () => {
    const nested = (deployment: string) =>
      [
        "    opscrew-cloud-plan:",
        "      - parallel:",
        "          - step:",
        "              image: node:24-alpine",
        "              script: ['true']",
        "      - stage:",
        `          deployment: ${deployment}`,
        "          steps:",
        "            - step:",
        "                image: node:24-alpine",
        "                script: ['true']",
        "",
      ].join("\n");
    expect(problemOf(own() + marked(nested("opscrew-cloud")))).toBeUndefined();
    expect(problemOf(own() + marked(nested("production")))).toContain("an environment other than");
  });

  it("keeps the jobs' environment from an app's", () => {
    expect(bitbucketEnvironmentName(plan)).toBe("opscrew-production");
    const cloud = { ...plan, environment: { name: "cloud" } } as unknown as typeof plan;
    expect(() => bitbucketEnvironmentName(cloud)).toThrow(/uses for its own jobs/);
  });
});
