import { listText } from "@opscrew/core";
import { type DeployPlan, runsAddons } from "@opscrew/plan-schema";
import { GITEA_ADDON, HEADSCALE_ADDON } from "../addons/with-data";
import { refusedBeforeChange } from "../previews/host";

/**
 * Stops a move before any change while `plan`'s server runs self-hosted Gitea or Headscale (#791).
 * After the move `addon disable` works on the new server only: on the user's own server the add-on
 * would stay with nothing to turn it off, and a server OpsCrew created is deleted with its data.
 * `move`: where to, whether beside another app there, its commands' flags and the one to run again.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export function requireNoAddonsLeft(
  plan: DeployPlan,
  move: { to: string; beside: boolean; flags: string; again: string },
): void {
  const on = [GITEA_ADDON, HEADSCALE_ADDON].filter((addon) => addon.on(plan));
  if (on.length === 0) return;
  const them = on.length === 1 ? "it" : "them";
  const labels = listText(on.map((addon) => addon.label));
  const data = listText(on.map((addon) => addon.data));
  const off = listText(on.map((addon) => `\`opscrew addon disable ${addon.id}${move.flags}\``));
  const own = plan.target.provider === "own";
  // Neither runs in a Portainer without a Swarm, nor for a second app on a server.
  const there = runsAddons({ provider: move.to }) && !move.beside;
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    `The server has ${labels}, and OpsCrew can't move ${them} to another server: ${
      own
        ? `nothing could turn ${them} off on the old one afterwards`
        : `finishing the move deletes the old one with ${data}`
    }.`,
    [
      own
        ? `Turn ${them} off first: ${off}. Without \`--delete-data\` that keeps ${data} on the old server.`
        : `First copy what you need from ${labels}. Then turn ${them} off: ${off}.`,
      `Then run \`${move.again}\` again.`,
      ...(there
        ? [`After the move you can turn ${them} on again on the new server, with no data.`]
        : []),
    ].join(" "),
  );
}
