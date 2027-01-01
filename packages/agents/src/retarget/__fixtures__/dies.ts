/** An ordinary move whose old side dies on the way (feature 105): nothing may reach for it then. */
import {
  DOMAIN,
  type MoveHarness,
  OLD_IDS,
  OLD_IPV4,
  ScriptedRunner,
} from "../../testing";
import { abortRetarget } from "../abort";
import { finishRetarget } from "../finish";
import { runRetarget } from "../run";
import type { GiveUpOptions, RetargetServices } from "../types";

export const LOST: GiveUpOptions = { serverLost: "app" };

/** The old side of `h`'s move is gone from now on; at its provider too, unless `listed`. */
export function dies(h: MoveHarness, own: RetargetServices = h.services, listed = false) {
  const touched: string[] = [];
  const reach = (what: string): never => {
    touched.push(what);
    throw new Error(`${what}: the old side was asked`);
  };
  const names = (args: readonly string[]) => args.some((arg) => arg.includes(OLD_IPV4));
  const { streams, runner, fetch } = h.deps;
  h.deps.streams = {
    open: (command, args, options) => {
      if (names(args)) reach("its Docker");
      return (streams ?? h.hosts.streams).open(command, args, options);
    },
  };
  h.deps.runner = new ScriptedRunner(async (command, args, options) => {
    if (["ssh", "scp", "ssh-keyscan"].includes(command) && names(args)) reach(command);
    return runner.run(command, args, options);
  });
  h.deps.fetch = async (input, init) => {
    const { hostname } = new URL(String(input));
    if (hostname === OLD_IPV4) reach("its HTTP");
    if (hostname === DOMAIN && h.engine.dnsServer()?.ipv4 === OLD_IPV4) {
      throw new TypeError("fetch failed");
    }
    return fetch(input, init);
  };
  const id = OLD_IDS.hetzner;
  if (!listed) h.engine.gone.add(id);
  const hetzner = own.servers?.hetzner;
  const services: RetargetServices = {
    ...own,
    remote: (ip) =>
      ip === OLD_IPV4
        ? { host: ip, run: async () => reach("ssh as deploy") }
        : (own.remote ?? h.hosts.remote)(ip),
    ...(hetzner === undefined
      ? {}
      : {
          servers: {
            ...own.servers,
            hetzner: {
              ...hetzner,
              findAppServers: async () => (listed ? [{ id, name: "shop", status: "off" }] : []),
            },
          },
        }),
    lostProbe: {
      port: async (host) => (host === "github.com" ? "open" : "silent"),
      web: async () => ({ kind: "silent" }),
    },
  };
  return {
    touched,
    services,
    /** The old side runs again, and answers everything as before. */
    back() {
      Object.assign(h.deps, { streams, runner, fetch });
      h.engine.gone.delete(id);
    },
    finish: (more: GiveUpOptions = LOST) =>
      finishRetarget(h.deps, { services, confirm: h.confirm, ...more }),
    abort: (more: GiveUpOptions = LOST) =>
      abortRetarget(h.deps, { services, confirm: h.confirm, ...more }),
    move: (more: GiveUpOptions = LOST) => runRetarget(h.deps, { services, ...more }),
  };
}
