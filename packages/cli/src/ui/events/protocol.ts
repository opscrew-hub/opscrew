import { RUNNING_KINDS } from "@opscrew/agents";
import { z } from "zod";

/**
 * The CLI's event protocol (`--ui events`), version 1: the lines the CLI writes to standard
 * output and the answers it reads from standard input, one JSON object per line
 * (specs/096-cli-events/contracts/events-protocol.md).
 */
export const EVENTS_PROTOCOL = 1;

/** A question's number: counts up from 1 in a run. */
const AskIdSchema = z.number().int().positive();

/** A plan's hash: the bare 64-character lowercase hex SHA-256, exactly what `--approve` takes. */
const PlanHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

const ChoiceSchema = z.strictObject({
  value: z.string(),
  label: z.string(),
  hint: z.string().optional(),
});

const ask = { type: z.literal("ask"), id: AskIdSchema };

/** One question the CLI asks, by kind. */
export const AskLineSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...ask,
    kind: z.literal("select"),
    message: z.string(),
    options: z.array(ChoiceSchema),
    initial: z.string().optional(),
  }),
  z.strictObject({
    ...ask,
    kind: z.literal("multiselect"),
    message: z.string(),
    options: z.array(ChoiceSchema),
    initial: z.array(z.string()).optional(),
    required: z.boolean(),
  }),
  z.strictObject({
    ...ask,
    kind: z.literal("text"),
    message: z.string(),
    placeholder: z.string().optional(),
    initial: z.string().optional(),
  }),
  z.strictObject({
    ...ask,
    kind: z.literal("confirm"),
    message: z.string(),
    initial: z.boolean().optional(),
  }),
  z.strictObject({ ...ask, kind: z.literal("password"), message: z.string() }),
  z.strictObject({
    ...ask,
    kind: z.literal("approval"),
    title: z.string(),
    lines: z.array(z.string()),
    planHash: PlanHashSchema.optional(),
    phrase: z.string().optional(),
  }),
]);

/** Every line the CLI writes in event mode. */
export const EventLineSchema = z.union([
  z.strictObject({
    type: z.literal("hello"),
    protocol: z.literal(EVENTS_PROTOCOL),
    version: z.string(),
    client: z.string(),
  }),
  z.strictObject({
    type: z.literal("progress"),
    stream: z.enum(["stdout", "stderr"]),
    text: z.string(),
  }),
  AskLineSchema,
  z.strictObject({
    type: z.literal("invalid"),
    id: AskIdSchema.optional(),
    message: z.string(),
  }),
  z.strictObject({
    type: z.literal("result"),
    ok: z.boolean(),
    exitCode: z.number().int().nonnegative(),
    code: z.string().optional(),
    message: z.string().optional(),
    hint: z.string().optional(),
    plans: z
      .array(z.strictObject({ label: z.string(), hash: PlanHashSchema }))
      .min(1)
      .optional(),
    approve: z.string().optional(),
    morePlans: z
      .array(
        z.strictObject({
          plan: z.string(),
          certain: z.boolean(),
          when: z.string().optional(),
        }),
      )
      .min(1)
      .optional(),
    running: z
      .strictObject({
        what: z.enum(RUNNING_KINDS),
        app: z.string().optional(),
        runId: z.string().optional(),
        endsAt: z.iso.datetime().optional(),
      })
      .optional(),
  }),
]);

/** What a client may answer: text, yes or no, or a list of choices' values. */
export const AnswerValueSchema = z.union([z.string(), z.boolean(), z.array(z.string())]);

/** One line the client writes: an answer, a cancel or a decline, for one question's number. */
export const AnswerLineSchema = z.union([
  z.strictObject({ id: AskIdSchema, value: AnswerValueSchema }),
  z.strictObject({ id: AskIdSchema, cancel: z.literal(true) }),
  z.strictObject({ id: AskIdSchema, decline: z.literal(true) }),
]);

/** Only the number of a line that names one, to say which question a refused line was for. */
export const AnswerIdSchema = z.object({ id: AskIdSchema });

export type AskLine = z.infer<typeof AskLineSchema>;
export type AskKind = AskLine["kind"];
export type EventLine = z.infer<typeof EventLineSchema>;
export type AnswerValue = z.infer<typeof AnswerValueSchema>;
export type AnswerLine = z.infer<typeof AnswerLineSchema>;
