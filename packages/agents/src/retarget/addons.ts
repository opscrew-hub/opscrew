import { listText } from "@opscrew/core";
import { type DeployPlan, giteaOf, headscaleOf } from "@opscrew/plan-schema";
import { refusedBeforeChange } from "../previews/host";

/** The add-ons with data of their own that a move neither takes along nor removes. */
const STAYING_ADDONS = [
  {
    id: "gitea",
    label: "self-hosted Gitea",
    data: "its repositories and database",
    on: (plan: DeployPlan) => giteaOf(plan) !== undefined,
  },
  {
    id: "headscale",
    label: "self-hosted Headscale",
    data: "its database, private key and access policy",
    on: (plan: DeployPlan) => headscaleOf(plan) !== undefined,
  },
] as const;

/**
 * Stops a move before any change while `plan`'s server runs self-hosted Gitea or Headscale (#791).
 * After the move `addon disable` works on the new server only: on the user's own server the add-on
 * would stay with nothing to turn it off, and a server OpsCrew created is deleted with its data.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export function requireNoAddonsLeft(plan: DeployPlan, flags: string, again: string): void {
  const on = STAYING_ADDONS.filter((addon) => addon.on(plan));
  if (on.length === 0) return;
  const them = on.length === 1 ? "it" : "them";
  const data = listText(on.map((addon) => addon.data));
  const after =
    plan.target.provider === "own"
      ? `nothing could turn ${them} off on the old one afterwards`
      : `finishing the move deletes the old one with ${data}`;
  const kept =
    plan.target.provider === "own"
      ? `Without \`--delete-data\` that keeps ${data} on the old server`
      : "The data is deleted with the old server when the move finishes, so copy what you need from it first";
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    `The server has ${listText(on.map((addon) => addon.label))}, and OpsCrew can't move ${them} to another server: ${after}.`,
    `Turn ${them} off first: ${listText(on.map((addon) => `\`opscrew addon disable ${addon.id}${flags}\``))}. ${kept}. Then run \`${again}\` again. After the move you can turn ${them} on again on the new server, with no data.`,
  );
}
