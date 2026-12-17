/**
 * The game-query sample a game-server agent adds to its `status` reply as `query` (feature 090,
 * plan.md D6, spec FR-9012). The agent's fragment checks every field by hand; this schema is the
 * contract for readers, and every output of the codec and the exchange is tested against it.
 */
import * as z from "zod/mini";
import { hasControlCharacter, MAP_MAX_LENGTH } from "./a2s";

const count = z.number().check(z.int(), z.gte(0), z.lte(255));

const common = {
  v: z.literal(1),
  /** Any protocol name, so a reader also accepts an `unsupported` sample naming a newer one. */
  protocol: z.string().check(z.regex(/^[a-z0-9-]{1,32}$/)),
  /** When the attempt ended. */
  sampledAt: z.iso.datetime({ offset: true }),
};

const OkSampleSchema = z.object({
  ...common,
  state: z.literal("ok"),
  players: count,
  maxPlayers: count,
  bots: count,
  map: z.optional(
    z.string().check(
      z.maxLength(MAP_MAX_LENGTH),
      z.refine((map) => !hasControlCharacter(map), "The map holds a control character."),
    ),
  ),
});

const OtherSampleSchema = z.object({
  ...common,
  state: z.enum(["stopped", "unavailable", "malformed", "unsupported"]),
  players: z.optional(z.never()),
  maxPlayers: z.optional(z.never()),
  bots: z.optional(z.never()),
  map: z.optional(z.never()),
});

/**
 * A game-query sample, version 1. Counts and `map` come only with `ok`. Read by the dashboard from
 * the `status` reply of both game-server agents (Docker and native).
 */
export const GameQuerySampleSchema = z.discriminatedUnion("state", [
  OkSampleSchema,
  OtherSampleSchema,
]);

/** A game-query sample, version 1. */
export type GameQuerySample = z.infer<typeof GameQuerySampleSchema>;
