/**
 * Feature 085's Ruby runtime check in design (T8507): OpsCrew's static check of a Ruby runtime's
 * configuration (`checkRubyRuntimeConfig`), run over the app's own files for a plan that sets
 * `app.build.rubyRuntime`. Design refuses the plan on a `high` finding and shows a `medium` one. The
 * renderer checks the image OpsCrew writes itself.
 *
 * Only what the deployed image runs is read: for Rails, `config/application.rb` and
 * `config/environments/production.rb` in the app's folder; for the user's own Dockerfile, that
 * Dockerfile (`app.dockerfile`, whatever its name) and the `*.sh` scripts its `ENTRYPOINT` and
 * `CMD` run; and the values design knows of the plan's environment (the fixed production settings).
 * For the Dockerfile OpsCrew writes it also says which npm or Yarn settings files its
 * `.dockerignore` keeps out, since a private package then doesn't install.
 */
import { join } from "node:path";
import { listText, readTextIfExists } from "@opscrew/core";
import { listProjectFiles } from "@opscrew/detect";
import type { RubyBuiltApp } from "@opscrew/iac-templates";
import type { DeployPlan, ProjectFacts } from "@opscrew/plan-schema";
import { checkRubyRuntimeConfig, type RubyRuntimeFile, SEVERITY_RANK } from "@opscrew/secops";
import { fixedProductionValue } from "../shared/app-env";
import { appDirOf, under } from "./code-changes";
import { lineOf, type PythonAppCheck, startScripts } from "./python-checks";

/** The Rails settings production loads. */
const RAILS_SETTINGS = ["config/application.rb", "config/environments/production.rb"];

/**
 * Checks the app's own Ruby settings for a plan that sets `app.build.rubyRuntime` (module comment);
 * a plan without one is not checked, so it designs as it did. `app` is what the image is rendered
 * of (`rubyBuiltApp`). Reads the repository at `root`, nothing else.
 */
export async function checkRubyApp(
  root: string,
  facts: ProjectFacts,
  plan: Pick<DeployPlan, "app">,
  app: RubyBuiltApp,
): Promise<PythonAppCheck> {
  const build = plan.app.build;
  if (build?.rubyRuntime === undefined) return { refused: [], warnings: [] };
  const files: RubyRuntimeFile[] = [];
  const add = async (path: string, kind?: "dockerfile") => {
    const content = await readTextIfExists(join(root, ...path.split("/"))).catch(() => undefined);
    if (content !== undefined) {
      files.push({ path, content, ...(kind === undefined ? {} : { kind }) });
    }
    return content;
  };
  if (build.builder === "own-dockerfile") {
    const dockerfile = await add(plan.app.dockerfile, "dockerfile");
    if (dockerfile !== undefined) {
      const all = (await listProjectFiles(root)).files;
      for (const script of startScripts(dockerfile, all, plan.app.buildContext ?? ".")) {
        await add(script);
      }
    }
  }
  const env: Record<string, string> = {};
  for (const variable of plan.app.env) {
    const fixed = variable.source === "derived" ? fixedProductionValue(variable.name) : undefined;
    if (fixed !== undefined) env[variable.name] = fixed;
  }
  // Rails' settings by their path in the app's folder, which is how the check knows them; the
  // finding then names the file from the repository root.
  const dir = appDirOf(facts);
  const own = checkRubyRuntimeConfig({ framework: app.framework, files, env });
  const settings: RubyRuntimeFile[] = [];
  if (app.framework === "rails") {
    for (const path of RAILS_SETTINGS) {
      const file = join(root, ...under(dir, path).split("/"));
      const content = await readTextIfExists(file).catch(() => undefined);
      if (content !== undefined) settings.push({ path, content });
    }
  }
  const rails = checkRubyRuntimeConfig({ framework: app.framework, files: settings }).map((f) =>
    f.file === undefined ? f : { ...f, file: under(dir, f.file) },
  );
  const findings = [...own, ...rails];
  const tokens = build.builder === "generated-dockerfile" ? (app.npmTokenFiles ?? []) : [];
  return {
    refused: findings
      .filter((f) => SEVERITY_RANK[f.severity] >= SEVERITY_RANK.high)
      .map((f) => lineOf(f)),
    warnings: [
      ...findings.filter((f) => f.severity === "medium").map((f) => lineOf(f)),
      ...(tokens.length === 0
        ? []
        : [
            `${listText(tokens)} ${tokens.length === 1 ? "holds" : "hold"} a package registry's token, so OpsCrew's .dockerignore keeps ${tokens.length === 1 ? "it" : "them"} out of the image, and a private package of the front end won't install in its build. Revoke the token if someone else has had a copy. When the front end needs private packages, write \${NPM_TOKEN} in its place and add NPM_TOKEN to app.env with secret: true and buildSecret: true: OpsCrew's Dockerfile gives it to the front end's install step only.`,
          ]),
    ],
  };
}
