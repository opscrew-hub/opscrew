/**
 * What holds an app's pool of servers on demand alone at its provider, in that provider's words
 * (feature 100): a project unless its declaration names something else (`controllerToken.place`).
 */
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";

const declared = (provider: string | undefined) =>
  CLOUD_PROVIDER_DECLARATIONS.find(({ id }) => id === provider)?.controllerToken;

/**
 * The place as texts name it, for example `project` or `data centre`: `a`, `the` and `its` fit before
 * it, and an `s` makes it plural. `provider` is undefined where nothing says which one has the pool.
 */
export function poolPlace(provider: string | undefined): string {
  return declared(provider)?.place ?? "project";
}

/** How the provider's declaration says to make the place and its credential; undefined without. */
export function poolSetup(provider: string): string | undefined {
  return declared(provider)?.setup;
}
