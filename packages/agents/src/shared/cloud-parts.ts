/** The parts of an app on a managed cloud, and whether they say that it is stopped (feature 110). */
import type { ManagedAppPart } from "@opscrew/contracts";

/** `the worker mailer`, for a user. */
export const partName = ({ kind, name }: Pick<ManagedAppPart, "kind" | "name">): string =>
  kind === "web"
    ? "the web process"
    : kind === "worker"
      ? `the worker ${name}`
      : `the schedule of the job ${name}`;

/**
 * Whether the app is stopped: its web process is there, and nothing that is there is on. An app whose
 * web process alone is off isn't: a stop that was cut off, or a change by hand, left that.
 */
export const appStopped = (parts: readonly ManagedAppPart[]): boolean =>
  parts.some(({ kind, state }) => kind === "web" && state === "off") &&
  parts.every(({ state }) => state !== "on");
