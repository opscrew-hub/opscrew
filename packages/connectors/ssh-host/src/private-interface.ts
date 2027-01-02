// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * The interface of a provider's private network inside a server that got it while it ran (feature
 * 126, D12), for a provider that leaves its setup to the server: one netplan file of OpsCrew's own,
 * matched by the interface's MAC address, with the server's address there and nothing else. It sets
 * no route and no DNS server, so the server's public address stays the way in and out, and the
 * order the interfaces come up in doesn't matter. Runs under the dead-man switch: unless a new SSH
 * login works, the server takes the file away again on its own.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { z } from "zod";
import { isIpv4 } from "./network";
import { type HostPrivilege, readAsRoot, readFailure } from "./privilege";

/** OpsCrew's netplan file; the number puts it after cloud-init's `50-cloud-init.yaml`. */
export const PRIVATE_INTERFACE_FILE = "/etc/netplan/60-opscrew-private.yaml";

/** The step's parameters: the interface's MAC address and the server's address with its prefix. */
export const PrivateInterfaceParamsSchema = z.strictObject({
  mac: z
    .string()
    .transform((mac) => mac.toLowerCase())
    .pipe(
      z.string().regex(/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/, {
        message: "must be a MAC address such as fa:16:3e:00:00:01",
      }),
    ),
  address: z.string().refine(
    (address) => {
      const [ip, prefix, ...rest] = address.split("/");
      return (
        rest.length === 0 &&
        ip !== undefined &&
        isIpv4(ip) &&
        /^(?:[89]|[12]\d|30)$/.test(prefix ?? "")
      );
    },
    { message: "must be an IPv4 address with its prefix such as 10.126.1.10/24" },
  ),
});
export type PrivateInterfaceParams = z.infer<typeof PrivateInterfaceParamsSchema>;

/**
 * The netplan file: this interface's address, no routes, no DNS. It isn't `optional`: Docker starts
 * once the network is up, and publishes the balancer's port on this address. An interface that is
 * gone holds nothing up, and sshd never waits for the network.
 */
export function privateInterfaceFile({ mac, address }: PrivateInterfaceParams): string {
  return `# Managed by OpsCrew: the provider's private network, behind the app's load balancer. It sets no
# route and no DNS server: this server is reached, and reaches others, over its public address.
network:
  version: 2
  ethernets:
    opscrew-private:
      match:
        macaddress: "${mac}"
      dhcp4: false
      dhcp6: false
      accept-ra: false
      link-local: []
      addresses:
        - "${address}"
`;
}

/**
 * Shell helpers. `interface_of_mac` names the one interface with `$MAC` (nothing when there is none
 * or more than one: bridges and bonds can share their member's); `has_address` tells whether it
 * has `$ADDRESS`; `has_default_route` whether a default route goes through it.
 */
export const PRIVATE_INTERFACE_FUNCTIONS = `interface_of_mac() {
  found=''
  for file in /sys/class/net/*/address; do
    [ "$(tr 'A-F' 'a-f' < "$file" 2>/dev/null)" = "$MAC" ] || continue
    name=\${file#/sys/class/net/}
    name=\${name%/address}
    [ ! -e "/sys/class/net/$name/bridge" ] || continue
    [ -z "$found" ] || return 1
    found=$name
  done
  [ -n "$found" ] || return 1
  printf '%s\\n' "$found"
}
has_address() { ip -4 -o addr show dev "$1" 2>/dev/null | grep -qF " $ADDRESS "; }
has_default_route() {
  [ -n "$(ip -4 route show default dev "$1" 2>/dev/null)$(ip -6 route show default dev "$1" 2>/dev/null)" ]
}`;

/**
 * Reads over SSH whether the interface already has its address, set by OpsCrew's file or by the
 * server's own first boot, by the step's read-only `check` script.
 */
export async function readPrivateInterface(
  remote: RemoteExec,
  privilege: HostPrivilege,
  check: string,
  rootImage?: string,
): Promise<boolean> {
  const unreachable = "OpsCrew could not read the server's private network interface.";
  const result = await readAsRoot(remote, privilege, rootImage, check, unreachable);
  if (result.exitCode !== 0) {
    throw readFailure(
      result,
      unreachable,
      "Check that the server is reachable over SSH, then try again.",
    );
  }
  return /^state=in-place$/m.test(result.stdout);
}
