import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testPlan } from "../testing";
import { changeSubject, type DescribeInput, describeChanges } from "./describe";
import type { BranchFacts, PlanSide } from "./facts";

const COPY = "opscrew/secrets.sops.json";
const PLAN = "opscrew/plan.yaml";

const plan = testPlan();
const variable = (name: string, secret = true) => ({ name, secret, source: "user" as const });
const withVariables = (...names: string[]): DeployPlan => ({
  ...plan,
  app: { ...plan.app, env: [...plan.app.env, ...names.map((name) => variable(name))] },
});

/** What a branch changes that touches `paths` and takes the plan from `was` to `is`. */
function facts(
  o: Partial<BranchFacts> & { was?: PlanSide; is?: PlanSide; paths?: string[] } = {},
): BranchFacts {
  const { was, is, paths = [PLAN], ...rest } = o;
  return {
    changes: paths.map((path) => ({ path, added: false })),
    moved: [],
    plans:
      is === undefined
        ? []
        : [{ file: PLAN, place: "prod", was: was ?? { state: "read", plan }, is }],
    rotated: new Map(),
    newValues: { named: new Map(), unnamed: false },
    commits: [],
    onlyThisRun: true,
    ...rest,
  };
}
const read = (of: DeployPlan): PlanSide => ({ state: "read", plan: of });

const input = (of: BranchFacts, o: Partial<DescribeInput> = {}): DescribeInput => ({
  plan,
  facts: of,
  copy: COPY,
  place: "prod",
  redact: (text) => text,
  folds: true,
  merge: ["Merging this deploys the app."],
  ...o,
});

const title = (of: BranchFacts) => changeSubject({ plan, facts: of, copy: COPY, place: "prod" });

describe("describeChanges", () => {
  it("names the variables added, and says that the recovery copy matches", () => {
    const changed = facts({
      is: read(withVariables("APP_OAUTH_CLIENT_ID", "APP_OAUTH_CLIENT_SECRET")),
      paths: [PLAN, COPY],
      newValues: {
        named: new Map([["prod", ["APP_OAUTH_CLIENT_ID", "APP_OAUTH_CLIENT_SECRET"]]]),
        unnamed: false,
      },
    });
    expect(describeChanges(input(changed))[0]).toBe(
      [
        "**What changes**",
        "- **Environment variables added:** `APP_OAUTH_CLIENT_ID` (secret), `APP_OAUTH_CLIENT_SECRET` (secret)",
        "- **Recovery copy:** updated to match",
        "",
        "Merging this deploys the app.",
      ].join("\n"),
    );
    expect(title(changed)).toBe("add 2 environment variables for shop");
  });

  it("doesn't name new values of a variable that goes", () => {
    const changed = facts({
      was: read(withVariables("OLD_TOKEN")),
      is: read(plan),
      paths: [PLAN, COPY],
      newValues: { named: new Map([["prod", ["OLD_TOKEN"]]]), unnamed: false },
    });
    const [body] = describeChanges(input(changed));
    expect(body).toContain("- **Environment variables removed:** `OLD_TOKEN`");
    expect(body).not.toContain("New values");
    expect(title(changed)).toBe("remove 1 environment variable for shop");
  });

  it("names new values of variables the app has already, and another environment's", () => {
    const changed = facts({
      paths: [COPY],
      newValues: {
        named: new Map([
          ["prod", ["STRIPE_SECRET_KEY"]],
          ["staging", ["STRIPE_SECRET_KEY"]],
        ]),
        unnamed: false,
      },
    });
    const [text] = describeChanges(input(changed));
    expect(text).toContain("- **New values for:** `STRIPE_SECRET_KEY`\n");
    expect(text).toContain("- **New values in `staging` for:** `STRIPE_SECRET_KEY`\n");
    expect(title(changed)).toBe("new values for 2 environment variables of shop");
  });

  it("never claims that no value is new when a commit doesn't say", () => {
    const changed = facts({ paths: [COPY], newValues: { named: new Map(), unnamed: true } });
    expect(describeChanges(input(changed))[0]).toContain(
      "- **Recovery copy:** updated. It may hold new values that its commits don't name\n",
    );
    expect(title(changed)).toBe("the recovery copy for shop");
  });

  it("says which key opens the copy when its key was rotated", () => {
    const changed = facts({ paths: [COPY], rotated: new Map([["prod", ["recovery-key"]]]) });
    const [text] = describeChanges(input(changed));
    expect(text).toContain("- **Rotated:** `recovery-key`\n");
    expect(text).toContain("Until the merge its old key opens it, then only the new one does");
  });

  it("says when files change only because a newer OpsCrew writes them", () => {
    const changed = facts({
      is: read(plan),
      paths: [PLAN, plan.cicd.workflowPath, "opscrew/runtime/compose.yaml"],
      version: { was: "0.2.17", is: "0.2.18" },
    });
    expect(describeChanges(input(changed))[0]).toContain(
      "- **Files OpsCrew writes:** the deploy pipeline and the files the app runs with change because OpsCrew `0.2.18` (before: `0.2.17`) writes them now; no setting changes\n",
    );
    expect(title(changed)).toBe("update the deployment of shop");
  });

  it.each([
    [{ state: "unreadable" }, read(plan), "can't read `opscrew/plan.yaml` as it was"],
    [read(plan), { state: "unreadable" }, "can't read `opscrew/plan.yaml` as it is"],
    [read(plan), { state: "missing" }, "`opscrew/plan.yaml` is removed"],
    [{ state: "missing" }, read(plan), "`opscrew/plan.yaml` is new"],
  ] as [PlanSide, PlanSide, string][])(
    "says it in one line when a plan is %o, now %o",
    (was, is, said) => {
      const changed = facts({ was, is, paths: [PLAN, plan.cicd.workflowPath] });
      const [text] = describeChanges(input(changed));
      expect(text.match(/\*\*Deployment plan:\*\*/g)).toHaveLength(1);
      expect(text).toContain(said);
      expect(text).not.toContain("no setting");
    },
  );

  it("names the environment of each change when the branch has another one's", () => {
    const changed = facts({
      paths: [PLAN, "opscrew/environments/staging/plan.yaml"],
      plans: [
        {
          file: "opscrew/environments/staging/plan.yaml",
          place: "staging",
          was: read(plan),
          is: read(withVariables("A")),
        },
        { file: PLAN, place: "prod", was: read(plan), is: read(withVariables("B")) },
      ],
    });
    const [text] = describeChanges(input(changed));
    expect(text.indexOf("added (`prod`):** `B`")).toBeGreaterThan(0);
    expect(text.indexOf("added (`staging`):** `A`")).toBeGreaterThan(text.indexOf("(`prod`)"));
  });

  it("gets shorter: fewer names, then no settings, and always what merging does", () => {
    const names = Array.from({ length: 100 }, (_, i) => `SETTING_${i}`);
    const many = withVariables(...names);
    const is: DeployPlan = {
      ...many,
      dns: { ...many.dns, www: !many.dns.www },
    };
    const changed = facts({ is: read(is) });
    const texts = describeChanges(
      input(changed, { intro: ["Why."], after: ["A note."], before: ["Do this first."] }),
    );
    expect(texts).toHaveLength(3);
    expect(texts[0]).toContain("and 40 more");
    expect(texts[1]).toContain("and 85 more");
    expect(texts[2]?.length).toBeLessThan(texts[1]?.length ?? 0);
    for (const text of texts) {
      expect(text).toContain("Do this first.\n\nMerging this deploys the app.");
    }
    expect(texts[2]).not.toMatch(/Why\.|A note\./);
    expect(texts[2]).toContain("- 1 setting changes in the plan");
  });

  it("folds a long list of settings where the host can, and counts it elsewhere", () => {
    const is = {
      ...plan,
      ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`newField${i}`, i])),
    } as DeployPlan;
    const changed = facts({ is: read(is) });
    const [folded] = describeChanges(input(changed));
    expect(folded).toContain("<details>\n<summary>8 more settings</summary>\n\n- **`newField");
    for (let i = 0; i < 20; i++) expect(folded).toContain(`\`newField${i}\``);
    const [flat, shorter] = describeChanges(input(changed, { folds: false }));
    expect(flat).not.toContain("<details>");
    expect(shorter).toContain("- 8 more settings change in the plan");
  });

  it("reads in order when several kinds of things change", () => {
    const { env } = withVariables("APP_OAUTH_CLIENT_ID").app;
    const is: DeployPlan = {
      ...plan,
      app: {
        ...plan.app,
        memoryMb: 1024,
        env: env.filter(({ name }) => name !== "SESSION_SECRET"),
      },
      services: [...plan.services, { kind: "valkey", name: "cache", version: "8", memoryMb: 256 }],
      security: { ...plan.security, sshAllowedCidrs: ["198.51.100.7/32"] },
      deploy: { ...plan.deploy, drainSeconds: 60 },
    } as DeployPlan;
    const changed = facts({
      is: read(is),
      paths: [PLAN, COPY, plan.cicd.workflowPath, "opscrew/infra/prod/main.tf"],
      newValues: { named: new Map([["prod", ["STRIPE_SECRET_KEY"]]]), unnamed: false },
      version: { was: "0.2.17", is: "0.2.18" },
    });
    const [text] = describeChanges(input(changed));
    expect(text).not.toContain("198.51.100.7");
    expect(text).toMatchInlineSnapshot(`
      "**What changes**
      - **Environment variables added:** \`APP_OAUTH_CLIENT_ID\` (secret)
      - **Environment variables removed:** \`SESSION_SECRET\`
      - **New values for:** \`STRIPE_SECRET_KEY\`
      - **Service added:** Valkey \`8\` (\`cache\`), memory 256 MB
      - **SSH access:** limited to 1 address range (before: open to every address)
      - **App memory:** 512 MB → 1 GB
      - **Time an old copy gets to finish requests:** 30 seconds → 60 seconds
      - **Recovery copy:** updated to match
      - **Files OpsCrew writes:** the deploy pipeline and the infrastructure code change to match, and as OpsCrew \`0.2.18\` (before: \`0.2.17\`) writes them

      Merging this deploys the app."
    `);
  });

  it("masks what looks like a secret, wherever it comes from", () => {
    const changed = facts({ paths: [COPY], rotated: new Map([["prod", ["hunter2"]]]) });
    expect(
      describeChanges(
        input(changed, { redact: (text) => text.replaceAll("hunter2", "[masked]") }),
      )[0],
    ).not.toContain("hunter2");
  });
});
