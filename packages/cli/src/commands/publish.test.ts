import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fakeFetch, fakeSecret } from "@opscrew/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { withServices } from "../deps";
import {
  GitOnlyRunner,
  projectContext,
  run,
  type TempProject,
  tempProject,
} from "../ui/__fixtures__/harness";

const TOKEN = fakeSecret("generic-password", "cli-publish");

let project: TempProject;
afterEach(() => project?.cleanup());

const answers = () =>
  fakeFetch(
    { "GET /user": { body: { login: "ana" } }, "GET /repos/ana/": { status: 404, body: {} } },
    { base: "https://gitea.com/api/v1" },
  );

/** `opscrew publish …` in a script; the harness's runner refuses every push. */
async function publish(...args: string[]) {
  const { fetch, calls } = answers();
  project.env.GITEA_TOKEN = TOKEN;
  const ctx = projectContext(project, { interactive: false });
  const code = await run(
    withServices(ctx, { fetch, runner: new GitOnlyRunner() }),
    "publish",
    ...args,
  );
  const output = `${ctx.output}${ctx.errors}`;
  expect(output).not.toContain(TOKEN);
  return { code, output, changes: calls.filter(({ method }) => method !== "GET") };
}

describe("opscrew publish", () => {
  it("shows the plan and its hash with --plan-only, and --approve takes only that hash", async () => {
    project = await tempProject();
    await writeFile(path.join(project.root, "index.html"), "<p>Hi</p>\n");
    const plan = await publish("--to", "gitea", "--name", "shop", "--plan-only");
    expect(plan.output).toContain("- Repository: shop (private)");
    expect(plan.output).toContain("(top folder): index.html");
    expect(plan.code).toBe(0);
    const hash = /Plan hash: ([0-9a-f]{64})/.exec(plan.output)?.[1] ?? "";

    const other = await publish("--to", "gitea", "--name", "shop", "--approve", "0".repeat(64));
    expect(other.code).toBe(1);
    expect(other.output).toContain("does not match --approve");
    expect([...plan.changes, ...other.changes]).toEqual([]);

    // The approved run goes on to create the repository, which this fake host doesn't answer.
    const approved = await publish("--to", "gitea", "--name", "shop", "--approve", hash);
    expect(approved.changes.map(({ path: at }) => at)).toEqual(["/user/repos"]);
  });

  it("needs --to, and has no way to make a repository public", async () => {
    project = await tempProject();
    expect((await publish()).code).toBe(2);
    expect((await publish("--to", "gitea", "--public")).code).toBe(2);
    const { code, output } = await publish("--to", "bitbucket");
    expect(code).not.toBe(0);
    expect(output).toMatch(/can't publish to Bitbucket/);
  });
});
