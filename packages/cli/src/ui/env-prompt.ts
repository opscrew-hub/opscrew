import type { EnvAnswer, EnvBatchContext, EnvQuestion } from "@opscrew/agents";
import { OpsCrewError } from "@opscrew/core";
import type { UiPrompts } from "./prompts";

const KEEP = "keep";
const USE_LOCAL = "use-local";
const TYPE = "type";
const SKIP = "skip";
const BACK = "back";

const MODE_KEEP_ALL = "keep-all";
const MODE_EDIT_SOME = "edit-some";
const MODE_REVIEW_ALL = "review-all";
const MODE_REQUIRED_ONLY = "required-only";
const MODE_PICK_OPTIONAL = "pick-optional";

const SUMMARY_CONFIRM = "confirm";
const SUMMARY_EDIT = "edit";
const SUMMARY_UNSET = "unset";

const SUMMARY_MAX_LINES = 15;

function cancelledEnv(environment: string, flag: string): OpsCrewError {
  const prod = environment === "prod";
  return new OpsCrewError(
    "APPROVAL_REFUSED",
    `You cancelled entering the ${prod ? "production environment" : `${environment} environment's values`}, so no deploy secrets were stored.`,
    {
      hint: `Run \`opscrew provision${flag}\` again to enter the values; it continues where it stopped.`,
    },
  );
}

type SingleResult = EnvAnswer | { back: true };

function initialActionFor(question: EnvQuestion, current: EnvAnswer | undefined): string {
  if (current !== undefined) {
    if ("keep" in current && question.keptValueAvailable === true) return KEEP;
    if ("useLocal" in current && question.localValueAvailable) return USE_LOCAL;
    if ("value" in current) return TYPE;
    if ("skip" in current) return SKIP;
  }
  if (question.keptValueAvailable === true) return KEEP;
  if (question.localValueAvailable) return USE_LOCAL;
  return question.optional === true ? SKIP : TYPE;
}

async function askSingleQuestion(
  prompts: UiPrompts,
  question: EnvQuestion,
  flag: string,
  options: { allowBack?: boolean; current?: EnvAnswer } = {},
): Promise<SingleResult> {
  const prod = question.environment === "prod";
  const valueFor = prod
    ? `Production value for ${question.name}`
    : `Value for ${question.name} in the ${question.environment} environment`;
  const kept = question.keptValueAvailable === true;
  const allowBack = options.allowBack === true;
  if (kept || question.localValueAvailable || allowBack) {
    const hasExisting = kept || question.localValueAvailable;
    const choice = await prompts.select({
      message: `${valueFor}${question.optional ? " (optional)" : ""}`,
      options: [
        ...(kept
          ? [{ value: KEEP, label: "Keep the value OpsCrew stored at an earlier run" }]
          : []),
        ...(question.localValueAvailable
          ? [{ value: USE_LOCAL, label: `Use the value from your local ${question.localFile}` }]
          : []),
        {
          value: TYPE,
          label: prod
            ? `Type a ${hasExisting ? "different " : ""}value for production`
            : `Type a ${hasExisting ? "different " : ""}value for the ${question.environment} environment`,
        },
        {
          value: SKIP,
          label: question.optional ? "Leave it unset and keep the app's default" : "Leave it unset",
        },
        ...(allowBack ? [{ value: BACK, label: "← Back to previous variable" }] : []),
      ],
      initialValue: initialActionFor(question, options.current),
    });
    if (prompts.isCancel(choice)) throw cancelledEnv(question.environment, flag);
    if (choice === BACK) return { back: true };
    if (choice === KEEP) return { keep: true };
    if (choice === USE_LOCAL) return { useLocal: true };
    if (choice === SKIP) return { skip: true };
  }
  const message = question.optional
    ? `${valueFor} (optional: leave empty to keep the app's default)`
    : `${valueFor} (leave empty to skip)`;
  const answer = question.secret
    ? await prompts.password({ message })
    : await prompts.text({ message });
  if (prompts.isCancel(answer)) throw cancelledEnv(question.environment, flag);
  const value = typeof answer === "string" ? answer : "";
  return value.trim() === "" ? { skip: true } : { value };
}

/**
 * Human-readable status of an answer for summaries and pickers. Never includes any value
 * (secret or plain), so no sensitive value can ever appear in terminal output.
 */
function answerStatus(question: EnvQuestion, answer: EnvAnswer | undefined): string {
  const effective = answer ?? { skip: true };
  if ("keep" in effective) return question.secret ? "keep stored (secret)" : "keep stored";
  if ("useLocal" in effective) {
    return question.secret ? `from ${question.localFile} (secret)` : `from ${question.localFile}`;
  }
  if ("value" in effective) return question.secret ? "set (secret, masked)" : "set";
  return question.optional ? "unset (app default)" : "unset";
}

function isSetAnswer(answer: EnvAnswer | undefined): boolean {
  return answer !== undefined && !("skip" in answer);
}

/**
 * Walks through `subset` in order, supporting `← Back to previous variable` at index > 0.
 * Updates `answers` in place.
 */
async function walkQuestions(
  prompts: UiPrompts,
  subset: readonly EnvQuestion[],
  answers: Map<string, EnvAnswer>,
  flag: string,
): Promise<void> {
  let index = 0;
  while (index < subset.length) {
    const question = subset[index] as EnvQuestion;
    const result = await askSingleQuestion(prompts, question, flag, {
      allowBack: index > 0,
      current: answers.get(question.name),
    });
    if ("back" in result) {
      index = Math.max(0, index - 1);
      continue;
    }
    answers.set(question.name, result);
    index += 1;
  }
}

/**
 * Displays a key-name summary (secret values masked, never printed) and lets the user confirm,
 * edit any single variable, or unset a set variable before secrets are stored.
 */
async function reviewAndConfirm(
  prompts: UiPrompts,
  questions: readonly EnvQuestion[],
  answers: Map<string, EnvAnswer>,
  environment: string,
  flag: string,
  print?: (text: string) => void,
): Promise<void> {
  const byName = new Map(questions.map((q) => [q.name, q]));
  while (true) {
    const setQuestions = questions.filter((q) => isSetAnswer(answers.get(q.name)));
    const unsetQuestions = questions.filter((q) => !isSetAnswer(answers.get(q.name)));
    if (print !== undefined) {
      const lines: string[] = ["\nApp environment variables summary:"];
      if (questions.length <= SUMMARY_MAX_LINES) {
        for (const q of questions) {
          lines.push(`  - ${q.name}: ${answerStatus(q, answers.get(q.name))}`);
        }
      } else {
        for (const q of setQuestions) {
          lines.push(`  - ${q.name}: ${answerStatus(q, answers.get(q.name))}`);
        }
        const unsetRequired = unsetQuestions.filter((q) => q.optional !== true);
        for (const q of unsetRequired) {
          lines.push(`  - ${q.name}: ${answerStatus(q, answers.get(q.name))}`);
        }
        const unsetOptionalCount = unsetQuestions.length - unsetRequired.length;
        if (unsetOptionalCount > 0) {
          lines.push(
            `  - (${unsetOptionalCount} optional ${unsetOptionalCount === 1 ? "variable" : "variables"} left unset to keep app defaults)`,
          );
        }
      }
      print(`${lines.join("\n")}\n`);
    }

    const action = await prompts.select({
      message: `Review app environment variables before storing (${setQuestions.length} set, ${unsetQuestions.length} unset)`,
      options: [
        { value: SUMMARY_CONFIRM, label: "Continue and save these environment variables" },
        { value: SUMMARY_EDIT, label: "Edit a variable" },
        ...(setQuestions.length > 0 ? [{ value: SUMMARY_UNSET, label: "Unset a variable" }] : []),
      ],
      initialValue: SUMMARY_CONFIRM,
    });
    if (prompts.isCancel(action)) throw cancelledEnv(environment, flag);
    if (action === SUMMARY_CONFIRM) return;

    if (action === SUMMARY_EDIT) {
      const target = await prompts.select({
        message: "Which variable would you like to edit?",
        options: questions.map((q) => ({
          value: q.name,
          label: q.name,
          hint: answerStatus(q, answers.get(q.name)),
        })),
      });
      if (prompts.isCancel(target)) throw cancelledEnv(environment, flag);
      const question = byName.get(target);
      if (question !== undefined) {
        const result = await askSingleQuestion(prompts, question, flag, {
          allowBack: false,
          current: answers.get(question.name),
        });
        if (!("back" in result)) answers.set(question.name, result);
      }
      continue;
    }

    if (action === SUMMARY_UNSET) {
      const target = await prompts.select({
        message: "Which variable would you like to unset?",
        options: setQuestions.map((q) => ({
          value: q.name,
          label: q.name,
          hint: answerStatus(q, answers.get(q.name)),
        })),
      });
      if (prompts.isCancel(target)) throw cancelledEnv(environment, flag);
      answers.set(target, { skip: true });
    }
  }
}

/**
 * The interactive question `provision` asks for each value of the environment's app: keep the
 * value OpsCrew stored at an earlier run (first, when it has one), reuse the value in its local
 * file (`.env` for prod, `.env.<env>` for another; only when there is one and the user picks
 * it), type a value (always masked for a secret) or leave it unset. Prod's values
 * are called production values, another environment's are named for it. Values are returned to
 * the phase and never printed. `flag` is the run's `--app` and `--env` (`ChosenEnvironment.flag`),
 * for the command a cancelled prompt names.
 */
export function createEnvPrompt(
  prompts: UiPrompts,
  flag: string,
): (question: EnvQuestion) => Promise<EnvAnswer> {
  return async (question) => {
    const result = await askSingleQuestion(prompts, question, flag);
    return "back" in result ? { skip: true } : result;
  };
}

/**
 * Interactive batch wizard for all user-supplied environment variables during `opscrew provision`:
 * - On re-provision (`context.hasRecordedValues`), defaults to keeping stored values and optional
 *   defaults with an upfront "Keep current / Edit specific / Review all" choice (only asking
 *   brand-new required variables in the keep-current path).
 * - On first-time provision with optional variables, lets the user enter required variables only
 *   (keeping defaults for optional ones), pick specific optional variables, or review all.
 * - Supports `← Back to previous variable` during entry and shows a key-name summary (secret
 *   values masked, never printed) with an edit/unset loop before storing secrets.
 * - Surfaces a tip pointing to `opscrew values set` / `unset` (`opscrew vars`) for single-var updates.
 */
export function createEnvBatchPrompt(
  prompts: UiPrompts,
  flag: string,
  print?: (text: string) => void,
): (
  questions: readonly EnvQuestion[],
  context: EnvBatchContext,
) => Promise<Readonly<Record<string, EnvAnswer>>> {
  return async (questions, context) => {
    if (questions.length === 0) return {};
    const environment = questions[0]?.environment ?? "prod";
    const envLabel = environment === "prod" ? "production" : `${environment} environment`;
    const answers = new Map<string, EnvAnswer>(
      questions.map((q) => [
        q.name,
        q.keptValueAvailable === true ? { keep: true } : { skip: true },
      ]),
    );

    if (context.hasRecordedValues) {
      const keptCount = questions.filter((q) => q.keptValueAvailable === true).length;
      const newRequired = questions.filter(
        (q) => q.keptValueAvailable !== true && q.optional !== true,
      );
      const optionalUnsetCount = questions.filter(
        (q) => q.keptValueAvailable !== true && q.optional === true,
      ).length;
      print?.(
        `Tip: to update a single variable without re-running provision, use \`opscrew values set <NAME>${flag}\` or \`opscrew values unset <NAME>${flag}\` (alias: \`opscrew vars\`).\n`,
      );
      const parts = [
        `${keptCount} stored`,
        ...(optionalUnsetCount > 0 ? [`${optionalUnsetCount} optional unset`] : []),
        ...(newRequired.length > 0 ? [`${newRequired.length} new required`] : []),
      ];
      const mode = await prompts.select({
        message: `How would you like to handle ${envLabel} environment variables? (${parts.join(", ")})`,
        options: [
          {
            value: MODE_KEEP_ALL,
            label:
              newRequired.length > 0
                ? `Keep current app environment variables (only ask ${newRequired.length} new required)`
                : "Keep current app environment variables",
          },
          { value: MODE_EDIT_SOME, label: "Edit specific variables" },
          { value: MODE_REVIEW_ALL, label: `Review all ${questions.length} variables` },
        ],
        initialValue: MODE_KEEP_ALL,
      });
      if (prompts.isCancel(mode)) throw cancelledEnv(environment, flag);

      if (mode === MODE_KEEP_ALL) {
        if (newRequired.length === 0) return Object.fromEntries(answers);
        await walkQuestions(prompts, newRequired, answers, flag);
        await reviewAndConfirm(prompts, questions, answers, environment, flag, print);
        return Object.fromEntries(answers);
      }

      if (mode === MODE_EDIT_SOME) {
        const picked = await prompts.multiselect({
          message: "Select variables to edit (space to toggle, enter to confirm)",
          options: questions.map((q) => ({
            value: q.name,
            label: q.name,
            hint: answerStatus(q, answers.get(q.name)),
          })),
          required: false,
        });
        if (prompts.isCancel(picked)) throw cancelledEnv(environment, flag);
        const pickedSet = new Set(picked);
        const subset = questions.filter((q) => pickedSet.has(q.name));
        if (subset.length > 0) await walkQuestions(prompts, subset, answers, flag);
        await reviewAndConfirm(prompts, questions, answers, environment, flag, print);
        return Object.fromEntries(answers);
      }

      await walkQuestions(prompts, questions, answers, flag);
      await reviewAndConfirm(prompts, questions, answers, environment, flag, print);
      return Object.fromEntries(answers);
    }

    // First-time provision (no recorded app values yet).
    const required = questions.filter((q) => q.optional !== true);
    const optional = questions.filter((q) => q.optional === true);

    if (optional.length > 0) {
      print?.(
        `Tip: after provisioning, you can change a single variable anytime with \`opscrew values set <NAME>${flag}\` or \`opscrew values unset <NAME>${flag}\` (alias: \`opscrew vars\`).\n`,
      );
      const mode = await prompts.select({
        message: `Found ${questions.length} ${envLabel} environment variables (${required.length} required, ${optional.length} optional with defaults). How would you like to enter them?`,
        options: [
          {
            value: MODE_REQUIRED_ONLY,
            label:
              required.length > 0
                ? `Required only (${required.length}) — keep defaults for ${optional.length} optional`
                : `Keep defaults for all ${optional.length} optional variables`,
          },
          {
            value: MODE_PICK_OPTIONAL,
            label:
              required.length > 0
                ? `Required (${required.length}) + select specific optional variables`
                : "Select specific optional variables to set",
          },
          { value: MODE_REVIEW_ALL, label: `Review all ${questions.length} variables` },
        ],
        initialValue: MODE_REQUIRED_ONLY,
      });
      if (prompts.isCancel(mode)) throw cancelledEnv(environment, flag);

      let subset: EnvQuestion[];
      if (mode === MODE_REQUIRED_ONLY) {
        subset = [...required];
      } else if (mode === MODE_PICK_OPTIONAL) {
        const picked = await prompts.multiselect({
          message: "Select optional variables to set (space to toggle, enter to confirm)",
          options: optional.map((q) => ({
            value: q.name,
            label: q.name,
            hint: q.localValueAvailable ? `optional, in ${q.localFile}` : "optional, app default",
          })),
          required: false,
        });
        if (prompts.isCancel(picked)) throw cancelledEnv(environment, flag);
        const pickedSet = new Set(picked);
        subset = questions.filter((q) => q.optional !== true || pickedSet.has(q.name));
      } else {
        subset = [...questions];
      }

      if (subset.length > 0) {
        await walkQuestions(prompts, subset, answers, flag);
      }
      if (questions.length > 1 || subset.length > 0) {
        await reviewAndConfirm(prompts, questions, answers, environment, flag, print);
      }
      return Object.fromEntries(answers);
    }

    // All questions are required (no optional variables, no recorded values).
    await walkQuestions(prompts, questions, answers, flag);
    if (questions.length > 1) {
      await reviewAndConfirm(prompts, questions, answers, environment, flag, print);
    }
    return Object.fromEntries(answers);
  };
}
