// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash and GitHub Actions syntax, not JavaScript templates.
import type { DeployPlan } from "@opscrew/plan-schema";
import { ACTIONS } from "../pins";
import { ENCRYPTED_READER_FILE } from "../runtime/encrypted-reader";
import { artefactsFolder } from "../runtime-dir";
import type { RenderedFile } from "../types";
import { templateOf } from "./template";

/**
 * GitHub's limit on one `jobs.<job_id>.steps[*].run` value, in characters (issue #96). It applies
 * to every `run:`, with or without a `${{ … }}` expression in it.
 */
export const MAX_RUN_LENGTH = 21_000;

/** The folder, under the environment's artefacts folder, of the scripts moved out of the workflow. */
export const STEP_SCRIPTS_FOLDER = "deploy-steps";

/** The template of the moved scripts and their `.gitattributes`. */
const STEPS = templateOf("deploy-steps");

/** Characters a moved script's repository path may have: it appears in a double-quoted bash word. */
const SAFE_PATH = /^[A-Za-z0-9._/-]+$/;

/**
 * The bash invocation GitHub uses for a `run:` step, without its `{0}`: for a job with
 * `defaults.run.shell: bash`, `bash --noprofile --norc -eo pipefail {0}`; with no shell set (on
 * Linux), `bash -e {0}`.
 */
function bashFor(shell: "bash" | undefined): string {
  return shell === "bash" ? "bash --noprofile --norc -eo pipefail" : "bash -e";
}

/** Files that must match the generated workflow before promote or rollback can run it. */
export function workflowStepPaths(plan: DeployPlan, workflow: string): string[] {
  const folder = `${artefactsFolder(plan)}/${STEP_SCRIPTS_FOLDER}`;
  const paths = new Set<string>();
  for (const line of workflow.split("\n")) {
    const run = line.trim();
    for (const shell of [undefined, "bash"] as const) {
      const prefix = `exec ${bashFor(shell)} "$GITHUB_WORKSPACE/${folder}/`;
      if (!run.startsWith(prefix)) continue;
      const name = run.slice(prefix.length, -1);
      if (run.endsWith('"') && /^deploy-[a-z0-9-]+\.sh$/.test(name)) paths.add(`${folder}/${name}`);
    }
  }
  if (paths.size > 0) paths.add(`${folder}/.gitattributes`);
  // A moved script that starts the reader has its path in a comment of the step.
  const reader = `${folder}/${ENCRYPTED_READER_FILE}`;
  if (workflow.includes(reader)) paths.add(reader);
  return [...paths];
}

/** A file-name part from a step's id or name: lower-case letters, digits and dashes. */
function slug(text: string): string {
  const out = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return out.length > 0 ? out.slice(0, 48).replace(/-+$/, "") : "step";
}

/** The `run: |` body that starts at `steps[from]`, up to the next line that is not in it. */
function blockEnd(steps: readonly string[], from: number): number {
  let end = from;
  while (end < steps.length && (steps[end] === "" || steps[end]?.startsWith("    ") === true)) {
    end += 1;
  }
  return end;
}

/** The `run: |` script of one `step` without its indentation, and where it is; none without one. */
function scriptOf(
  step: readonly string[],
): { run: number; end: number; body: string[]; script: string } | undefined {
  const run = step.findIndex((line) => line === "  run: |" || line === "- run: |");
  if (run < 0) return undefined;
  const end = blockEnd(step, run + 1);
  const body = step.slice(run + 1, end).map((line) => line.slice(4));
  while (body.at(-1) === "") body.pop();
  return { run, end, body, script: `${body.join("\n")}\n` };
}

/** True when {@link moveLongRuns} moves `step`'s script to a file, where no expression may stay. */
export function runsFromFile(step: readonly string[]): boolean {
  return (scriptOf(step)?.script.length ?? 0) > MAX_RUN_LENGTH;
}

/**
 * Moves each `run: |` script of a job's `steps` (the step lines {@link run} and the job's steps
 * write: `- …` starts a step, `  key: …` is one of its keys, a script's lines are indented by four)
 * that is longer than {@link MAX_RUN_LENGTH} into its own repository file under `folder`
 * (`<job>-<step id or name>.sh`), and runs it from the checked-out workspace instead, with the
 * same bash and options GitHub would have run the script with (`shell`, the job's
 * `defaults.run.shell`), through `exec`, so its exit status, environment (the step's `env:`, the
 * runner's `GITHUB_OUTPUT`/`GITHUB_ENV`, an SSH agent's socket), standard streams and working
 * directory are those the step's own script had. The step's `id`, `name`, `if` and `env` stay.
 *
 * Steps no longer than the limit are left as they are, so a workflow with none renders as before
 * and gets no files.
 *
 * @throws Error when a long script holds a `${{ … }}` expression (a file is never evaluated by
 * GitHub), comes before the job's checkout, sets its own `shell:`, or when `folder` has
 * characters a bash word would treat specially.
 */
export function moveLongRuns(
  steps: readonly string[],
  options: { folder: string; job: string; shell: "bash" | undefined },
): { steps: string[]; files: RenderedFile[] } {
  const { folder, job, shell } = options;
  if (!SAFE_PATH.test(folder)) {
    throw new Error(`The deploy step scripts' folder ${folder} has characters bash would expand.`);
  }
  const out: string[] = [];
  const files: RenderedFile[] = [];
  const used = new Set<string>();
  let checkedOut = false;
  for (let from = 0; from < steps.length; ) {
    let next = from + 1;
    while (next < steps.length && !steps[next]?.startsWith("- ")) next++;
    const step = steps.slice(from, next);
    from = next;
    const found = scriptOf(step);
    if (found === undefined) {
      if (
        step.includes(`- uses: ${ACTIONS.checkout}`) ||
        step.includes(`  uses: ${ACTIONS.checkout}`)
      )
        checkedOut = true;
      out.push(...step);
      continue;
    }
    const { run, end, body, script } = found;
    if (script.length <= MAX_RUN_LENGTH) {
      out.push(...step);
      continue;
    }
    const label =
      step.find((line) => /^(?:- | {2})id: /.test(line))?.slice(6) ??
      step.find((line) => /^(?:- | {2})name: /.test(line))?.slice(8) ??
      "step";
    const where = `The deploy job's step ${label} (${script.length} characters)`;
    if (script.includes("${{"))
      throw new Error(`${where} holds a GitHub expression, so it cannot move to a file.`);
    if (!checkedOut) throw new Error(`${where} runs before the repository's checkout.`);
    if (step.some((line) => /^(?:- | {2})shell: /.test(line)))
      throw new Error(`${where} sets its own shell.`);
    const stem = `${job}-${slug(label)}`;
    let name = stem;
    for (let n = 2; used.has(name); n++) name = `${stem}-${n}`;
    used.add(name);
    const path = `${folder}/${name}.sh`;
    files.push({ path, content: script, kind: "runtime", mode: 0o644, template: STEPS });
    const reader = `${folder}/${ENCRYPTED_READER_FILE}`;
    out.push(
      ...step.slice(0, run + 1),
      ...(script.includes(reader) ? [`    # It starts ${reader}.`] : []),
      `    exec ${bashFor(shell)} "$GITHUB_WORKSPACE/${path}"`,
      ...step.slice(run + 1 + body.length, end),
      ...step.slice(end),
    );
  }

  if (files.length > 0) {
    // Git must not give the scripts CRLF line ends (core.autocrlf on Windows): bash would fail.
    files.push({
      path: `${folder}/.gitattributes`,
      content: "*.sh text eol=lf\n",
      kind: "runtime",
      mode: 0o644,
      template: STEPS,
    });
  }
  return { steps: out, files };
}
