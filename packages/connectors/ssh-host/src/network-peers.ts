/**
 * Takes servers off an app's private network at one server, now and after a restart, and changes
 * nothing else there (feature 100, T10020): `opscrew db promote` does it for the servers created on
 * demand when the app's own server, the only one that can update them, is gone.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { z } from "zod";
import { NetworkInterfaceSchema, networkConfigPath, WireGuardKeySchema } from "./network";
import { readFailure, runAsRoot } from "./privilege";
import { buildScript } from "./shell";

const NetworkPeersSchema = z.strictObject({
  interface: NetworkInterfaceSchema,
  publicKeys: z.array(WireGuardKeySchema).min(1),
});
/** The app's interface on the server, and the public keys whose servers leave it. */
export type NetworkPeers = z.input<typeof NetworkPeersSchema>;

/** Root's script: the peers leave the running interface first, then its file. Safe to run again. */
export function dropNetworkPeersScript(peers: NetworkPeers): string {
  const { interface: iface, publicKeys } = NetworkPeersSchema.parse(peers);
  return buildScript(
    "network.drop-peers",
    { IFACE: iface, KEYS: publicKeys.join(" "), CONFIG: networkConfigPath(iface) },
    `fail() { echo "opscrew: $1" >&2; exit 1; }
if wg show "$IFACE" peers >/dev/null 2>&1; then
  for key in $KEYS; do
    wg set "$IFACE" peer "$key" remove || fail "A server could not be taken off the private network ($IFACE)."
  done
fi
[ ! -L "$CONFIG" ] || fail "$CONFIG must not be a symlink."
if [ -f "$CONFIG" ]; then
  tmp=$(mktemp "$CONFIG.XXXXXX")
  awk -v RS= -v keys=" $KEYS " '
    {
      gone = 0
      count = split($0, line, "\\n")
      for (i = 1; i <= count; i++) if (line[i] ~ /^PublicKey = / && index(keys, " " substr(line[i], 13) " ")) gone = 1
    }
    !gone { if (some) print ""; print; some = 1 }
  ' "$CONFIG" > "$tmp"
  chmod 0600 "$tmp"
  mv -f "$tmp" "$CONFIG"
fi`,
  );
}

/**
 * Runs {@link dropNetworkPeersScript} on `remote`, root the way the login becomes it (`rootImage`:
 * the `docker` privilege's image).
 * @throws OpsCrewError `PHASE_PRECONDITION` when the login can't become root, `COMMAND_FAILED` when
 * the server doesn't answer or the change failed.
 */
export async function dropNetworkPeers(
  remote: RemoteExec,
  peers: NetworkPeers,
  options: { rootImage?: string } = {},
): Promise<void> {
  const result = await runAsRoot(remote, dropNetworkPeersScript(peers), {
    timeoutMs: 120_000,
    ...options,
    privilegeError:
      "OpsCrew cannot become root on this server, so it cannot change the app's private network there.",
  });
  if (result.exitCode === 0) return;
  throw readFailure(
    result,
    "OpsCrew could not change the app's private network on the server.",
    "Check that the server is reachable over SSH, then try again.",
  );
}
