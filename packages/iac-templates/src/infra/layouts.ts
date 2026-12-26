import type { CloudDeployTarget, DeployTarget } from "@opscrew/plan-schema";
import { isCloudProvider } from "@opscrew/plan-schema";
import { wrongTarget } from "../providers";
import type { InfraLayout, LayoutSide } from "../types";

/**
 * The root-module layouts of a move (specs/005-retarget/plan.md, "Templates"), in the order a
 * move uses them: `rename` (moves-only: the live server becomes `module.server_previous`), `both`
 * (the new server is created as `module.server`), `switched` (DNS follows the new server),
 * `finish` (the old server is removed), `abort-remove` (the new server is removed) and
 * `abort-rename` (moves-only: the old server becomes `module.server` again).
 */
export const MOVE_LAYOUTS = [
  "rename",
  "both",
  "switched",
  "finish",
  "abort-remove",
  "abort-rename",
] as const;
export type MoveLayoutName = (typeof MOVE_LAYOUTS)[number];

const isCloud = (side: DeployTarget): side is CloudDeployTarget => isCloudProvider(side.provider);

/**
 * `target` as a side of a move: a server OpsCrew creates, a server the user owns in public mode,
 * or a Portainer environment without a Cloudflare Tunnel (its app on a public address). Throws
 * {@link wrongTarget} for every other target: the move refuses them before any layout.
 */
function layoutSide(target: DeployTarget): LayoutSide {
  if (isCloud(target)) return target;
  switch (target.provider) {
    case "own":
      if (target.access === "public") return target;
      break;
    case "portainer":
      if (target.web.mode !== "tunnel" && target.redeploy === "updater") return target;
      break;
  }
  throw wrongTarget(
    "A move's layouts point the app's DNS records at a server's public address: a server OpsCrew creates, a server you own in public mode, or a Portainer environment without a Cloudflare Tunnel.",
  );
}

/**
 * The layout `name` of a move from `from` (the side being replaced, `plan.retarget.from.target`)
 * to `to` (the new side, `plan.target`). A cloud side is a server module; a server the user owns
 * and a Portainer environment are an address, so only a cloud side being replaced gets the
 * `moved` blocks (`rename`, `abort-rename`). Both cloud providers are rendered in every layout:
 * removing a module's resources needs its provider configuration until they are gone. A new
 * Portainer side serving the app's records on Cloudflare must have `web.records: true` (its own
 * root then keeps them). Throws {@link wrongTarget} for a side without a public address.
 */
export function moveLayout(
  name: MoveLayoutName,
  from: DeployTarget,
  to: DeployTarget,
): InfraLayout {
  const previous = layoutSide(from);
  const next = layoutSide(to);
  const providers = [previous, next].filter(isCloud).map((side) => side.provider);
  const renames = isCloud(previous);
  switch (name) {
    case "rename":
      return {
        previous,
        ...(renames ? { moved: { from: "server", to: "server_previous" } } : {}),
        live: "server_previous",
        providers,
      };
    case "both":
      return { server: next, previous, live: "server_previous", providers };
    case "switched":
      return { server: next, previous, live: "server", providers };
    case "finish":
      return { server: next, live: "server", providers };
    case "abort-remove":
      return { previous, live: "server_previous", providers };
    case "abort-rename":
      return {
        server: previous,
        ...(renames ? { moved: { from: "server_previous", to: "server" } } : {}),
        live: "server",
        providers,
      };
  }
}

/**
 * The layout of a move from AWS, Azure or Google Cloud to the server `to` (feature 104). The cloud's
 * infrastructure has a root of its own, so this one holds the new server alone, and with
 * `holdDns` none of the app's records while its domain still leads to the cloud. Throws
 * {@link wrongTarget} for a side without a public address.
 */
export function arrivalLayout(to: DeployTarget, { holdDns }: { holdDns: boolean }): InfraLayout {
  const server = layoutSide(to);
  return {
    server,
    live: "server",
    providers: isCloud(server) ? [server.provider] : [],
    ...(holdDns ? { holdDns } : {}),
  };
}

/**
 * The layout of a move off a server that is lost (feature 105), in every step of it: `finish`, with
 * the new server as `module.server` and the app's records pointing at it. A lost server OpsCrew
 * created was never renamed, so what it left (its firewall, its key, its address) is still at
 * `module.server`: the plan deletes that, or keeps it for a new server on the same provider. Throws
 * {@link wrongTarget} for a side without a public address.
 */
export function lostLayout(from: DeployTarget, to: DeployTarget): InfraLayout {
  const layout = moveLayout("finish", from, to);
  if (!isCloud(from)) return layout;
  return { ...layout, providers: [...new Set(layout.providers)], lost: from.provider };
}
