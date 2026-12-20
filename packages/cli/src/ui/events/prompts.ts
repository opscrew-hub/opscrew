import { OpsCrewError, type Redactor } from "@opscrew/core";
import type { UiChoice, UiPrompts } from "../prompts";
import type { AskOutcome, EventSession, ParseAnswer } from "./session";

/** What an event prompt returns when its question ends without an answer. */
const CANCEL = Symbol("opscrew.events.cancel");

function answerOrCancel<T>(outcome: AskOutcome<T>): T | symbol {
  return outcome.type === "answer" ? outcome.value : CANCEL;
}

const isChoice = (options: UiChoice[], value: string) =>
  options.some((option) => option.value === value);

const asText: ParseAnswer<string> = (value) =>
  typeof value === "string" ? { value } : { invalid: "Answer with text." };

/**
 * The prompts of event mode: each question is one `ask` over `session`, and every check the
 * terminal makes (a choice among the options, `validate`) runs here on the client's answer; a
 * refused answer gets `invalid` and the same ask again. A question that ends without an answer
 * returns a symbol `isCancel` recognises, so every command's cancel path applies. A password's
 * answer goes to `redactor` before it is returned; a declined password question (the client's
 * `decline`, or `--ui-passwords decline`) throws `INTERACTIVE_REQUIRED`.
 */
export function eventPrompts(
  session: EventSession,
  redactor: Redactor,
  command = "the same command",
): UiPrompts {
  return {
    async select({ message, options, initialValue }) {
      const outcome = await session.ask<string>(
        {
          kind: "select",
          message,
          options,
          ...(initialValue === undefined ? {} : { initial: initialValue }),
        },
        (value) =>
          typeof value === "string" && isChoice(options, value)
            ? { value }
            : { invalid: "Answer with the value of one of the options." },
      );
      return answerOrCancel(outcome);
    },

    async multiselect({ message, options, initialValues, required = true }) {
      const outcome = await session.ask<string[]>(
        {
          kind: "multiselect",
          message,
          options,
          ...(initialValues === undefined ? {} : { initial: initialValues }),
          required,
        },
        (value) => {
          if (!Array.isArray(value) || !value.every((item) => isChoice(options, item))) {
            return { invalid: "Answer with a list of the options' values." };
          }
          if (required && value.length === 0) return { invalid: "Choose at least one option." };
          return { value };
        },
      );
      return answerOrCancel(outcome);
    },

    async text({ message, placeholder, initialValue, validate }) {
      const outcome = await session.ask<string>(
        {
          kind: "text",
          message,
          ...(placeholder === undefined ? {} : { placeholder }),
          ...(initialValue === undefined ? {} : { initial: initialValue }),
        },
        (value) => {
          const text = asText(value);
          if ("invalid" in text) return text;
          const problem = validate?.(text.value);
          return problem === undefined ? text : { invalid: problem };
        },
      );
      return answerOrCancel(outcome);
    },

    async confirm({ message, initialValue }) {
      const outcome = await session.ask<boolean>(
        {
          kind: "confirm",
          message,
          ...(initialValue === undefined ? {} : { initial: initialValue }),
        },
        (value) =>
          typeof value === "boolean" ? { value } : { invalid: "Answer with true or false." },
      );
      return answerOrCancel(outcome);
    },

    async password({ message }) {
      const outcome = await session.ask({ kind: "password", message }, asText);
      if (outcome.type === "decline") {
        throw new OpsCrewError(
          "INTERACTIVE_REQUIRED",
          `${session.client} declined the password question "${message}", so OpsCrew stopped there.`,
          {
            hint: `Run ${inTerminal(command)} in a terminal: it asks for the password there.`,
          },
        );
      }
      if (outcome.type === "cancel") return CANCEL;
      // Masked in every later line, error and report of the run.
      redactor.addLiteral(outcome.value, "password");
      return outcome.value;
    },

    isCancel: (value: unknown): value is symbol => value === CANCEL,
  };
}

/** `command` as a sentence names it: an `opscrew …` command in backticks, other words as they are. */
export function inTerminal(command: string): string {
  return command.startsWith("opscrew") ? `\`${command}\`` : command;
}
