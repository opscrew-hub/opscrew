/**
 * The game query fragment's entry (feature 090, plan.md D4). `gen:bundle` builds it into an IIFE
 * for Node 18 (`GAME_QUERY_SCRIPT`) that the game agents embed only when their bounds have a query.
 * It sets one global, `OpsCrewGameQuery`, and loads nothing: the agent hands `createGameQuery` its
 * UDP socket maker and its clock. Nothing is exported, so the bundle has no `module.exports`.
 */
import { createGameQuery, GAME_QUERY_PROTOCOLS_SPOKEN } from "./reuse";

/** What the fragment gives its host. */
interface OpsCrewGameQuery {
  /** The protocols the fragment speaks. */
  readonly protocols: readonly string[];
  readonly createGameQuery: typeof createGameQuery;
}

const api: OpsCrewGameQuery = Object.freeze({
  protocols: Object.freeze([...GAME_QUERY_PROTOCOLS_SPOKEN]),
  createGameQuery,
});

(globalThis as { OpsCrewGameQuery?: OpsCrewGameQuery }).OpsCrewGameQuery = api;
