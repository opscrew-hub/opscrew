/**
 * What holds an app's pool of servers on demand alone at its provider, in that provider's words
 * (feature 100): a project unless its declaration names something else (`controllerToken.place`).
 */
import { CLOUD_PROVIDER_POOL_TEXTS } from "@opscrew/contracts";

/**
 * The place as texts name it, for example `project`, `account` or `data centre`: `a`/`an`, `the`
 * and `its` fit before it, and an `s` makes it plural. `provider` is undefined where nothing says
 * which one has the pool.
 */
export function poolPlace(provider: string | undefined): string {
  return CLOUD_PROVIDER_POOL_TEXTS[provider ?? ""]?.place ?? "project";
}

/** The place with its indefinite article, for example `a project` or `an account`. */
export function aPoolPlace(provider: string | undefined): string {
  const place = poolPlace(provider);
  return `${/^[aeiou]/i.test(place) ? "an" : "a"} ${place}`;
}

/** How the provider's declaration says to make the place and its credential; undefined without. */
export function poolSetup(provider: string): string | undefined {
  return CLOUD_PROVIDER_POOL_TEXTS[provider]?.setup;
}
