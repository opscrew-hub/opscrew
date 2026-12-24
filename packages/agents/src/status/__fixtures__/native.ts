/**
 * A native LinuxGSM game on the game host `app` with its database on the extra server `data`
 * (feature 093), for the tests of `status`, `verify`, `secure`, `logs` and `drift`: nothing runs in
 * Docker on the game host.
 */
import type { CommandRunner } from "@opscrew/contracts";
import {
  GAME_SERVICES,
  type NativeGame,
  type NativeHost,
  nativeServersPlan,
} from "../../provision/__fixtures__/native-servers";
import { APP_HOST, DATA_HOST, figuresOutput, type SplitWorld, splitWorld } from "./split";

/** The port each game's service answers on, on the private network. */
export const SERVICE_PORTS: Record<NativeGame, number> = { armarserver: 5432, mcserver: 3306 };

/** The unit of the fixture's game. */
export const GAME_UNIT = "opscrew-gamesrv-shop.service";

/** {@link splitWorld} with the native game `game`, both servers at Hetzner or the user's own. */
export async function nativeWorld(
  options: { host?: NativeHost; game?: NativeGame; runner?: CommandRunner } = {},
): Promise<SplitWorld & { secrets: string[] }> {
  const game = options.game ?? "armarserver";
  const host = options.host ?? "hetzner";
  const { network: _allocatedAgain, ...base } = nativeServersPlan({ host, game }).plan;
  const world = await splitWorld({
    base,
    data: host === "own" ? "own" : "cloud",
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
  const service = GAME_SERVICES[game].name;
  const port = SERVICE_PORTS[game];
  world.servers[APP_HOST] = { ps: "", ports: "", figures: figuresOutput([]) };
  world.servers[DATA_HOST] = {
    ps: `shop-${service}-1|running\n`,
    ports: `${service}|${world.prefix}.2:${port}->${port}/tcp\n`,
    figures: figuresOutput([`shop-${service}-1`]),
  };
  const secrets = Object.values(world.privateKeys);
  // The tests look for these in the output: make sure there is something to look for.
  if (secrets.length < 2) throw new Error("the fixture's network has no private keys");
  return { ...world, secrets };
}
