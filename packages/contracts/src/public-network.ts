// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
/**
 * The Docker networks of the containers that publish ports on a server. Docker keeps a visitor's
 * own IPv6 address only on a network with IPv6; on any other one a visitor over IPv6 comes from the
 * network's own address. Only containers that publish ports join these.
 */

/** The front proxy's of the shared edge. */
export const EDGE_PUBLIC_NETWORK = "opscrew-edge-public";

/** The storage edge's Caddy's. */
export const STORAGE_PUBLIC_NETWORK = "opscrew-storage-public";

/** Gitea's, with its SSH port published. */
export const GITEA_PUBLIC_NETWORK = "opscrew-gitea-public";

/**
 * The app's own, for its public ports and its companions', when the user turned IPv6 on for them
 * (`app.publicPortsIpv6`).
 */
export function appPublicNetwork(app: string): string {
  return `${app}-public`;
}

/**
 * There once the user approved the host plan's `ipv6-forwarding` step: without it a deploy
 * doesn't turn IPv6 forwarding on for a server the user owns.
 */
export const IPV6_APPROVED_FILE = "/var/lib/opscrew-ipv6";

/**
 * There on a server OpsCrew created: its cloud-init writes it, and no host plan does. It needs no
 * approval there. A server without it counts as the user's own.
 */
export const CREATED_SERVER_MARK = "/usr/local/sbin/opscrew-install-docker";

/** What Docker changes on the server with its first network with IPv6, for the plans that make one. */
export const IPV6_FORWARDING_TEXT =
  "IPv6 forwarding goes on for the whole server, and the policy of ip6tables' FORWARD chain becomes DROP";

/** What a plan that itself makes a published service's Docker network with IPv6 says about it. */
export const DOCKER_IPV6_TEXT = `Where the server has IPv6, Docker's network gets it too, so visitors keep their own IPv6 addresses; with it, ${IPV6_FORWARDING_TEXT}.`;

/** Holds the Docker version with which IPv6 didn't work on the network, tried again on another. */
const IPV6_OFF_LABEL = "dev.opscrew.ipv6-off";

/** Prints the default ones of the IPv6 routes in a file or on standard input (`/proc/net/ipv6_route`). */
const DEFAULT_ROUTES = `_pn_default_routes() { awk '$1 == "00000000000000000000000000000000" && $2 == "00" && $NF != "lo" { print $9 ":" $NF }' "$@"; }`;

/** Prints the interfaces with a public IPv6 address of limited life in a file (`/proc/net/if_inet6`). */
const PASSING_ADDRESSES = `_pn_passing_addresses() { awk '$4 == "00" && $1 ~ /^[23]/ && $5 !~ /^[89a-f]/ && $6 != "lo" { print $6 }' "$@"; }`;

/**
 * POSIX `sh` functions (also under `set -eu` and `pipefail`), with the kernel's files under `o.proc`, that say what
 * the user should know in lines starting with `o.notice`:
 * - `public_network <name> <compose project> [no | off]`: the network is there, with IPv6 when the
 *   server has an IPv6 route to the internet and Docker can make one, and never with `no`, or `off`,
 *   which also keeps it so until Docker's version changes. A network that has to change is replaced
 *   while its containers run. It carries the project's label, so it goes with the project.
 *   Docker turns IPv6 forwarding on with such a network, and the kernel then drops a route, and lets
 *   an address expire, that came from router advertisements unless the interface's `accept_ra` is 2:
 *   there the network stays without IPv6, and OpsCrew never changes that setting. With
 *   `o.approved`, forwarding must be on already, or that file or `o.created` be there.
 * - `public_network_check <name> <compose project>`, once its containers run: attaches a container
 *   of the project that publishes a port to everyone and isn't on the network (a deploy was cut off
 *   while it replaced the network). When one has no IPv6 default route, its ports aren't published
 *   through the network, so the network goes on without IPv6. One without `cat` isn't checked.
 * - `public_network_ports <name>`, after the health checks: names each published port nothing in its
 *   container listens on over IPv6.
 */
export function publicNetworkShell(
  o: { proc?: string; etc?: string; notice?: string; approved?: string; created?: string } = {},
): string[] {
  const { proc = "/proc", etc = "/etc", notice = "::notice::", approved, created } = o;
  const read = (network: string, format: string) =>
    `$(docker network inspect ${network} --format '${format}' 2> /dev/null)`;
  return [
    DEFAULT_ROUTES,
    PASSING_ADDRESSES,
    "_pn_ipv6_here() {",
    `  _pn_routes=$(_pn_default_routes ${proc}/net/ipv6_route 2> /dev/null) || return 1`,
    '  [ -n "$_pn_routes" ] || return 1',
    `  if [ "$(cat ${proc}/sys/net/ipv6/conf/all/forwarding 2> /dev/null)" = 1 ]; then return 0; fi`,
    "  _pn_risky=",
    "  for _pn_route in $_pn_routes; do",
    // RTF_ADDRCONF (0x00040000): the kernel took the route from a router advertisement.
    '    case "$_pn_route" in',
    "      ???[4-7c-f]*)",
    '        _pn_dev="${_pn_route#*:}"',
    `        if [ "$(cat "${proc}/sys/net/ipv6/conf/$_pn_dev/accept_ra" 2> /dev/null)" != 2 ]; then _pn_risky=$_pn_dev; fi`,
    "        ;;",
    "    esac",
    "  done",
    // The kernel makes addresses from advertisements only with 1; a network manager sets 0.
    `  for _pn_dev in $(_pn_passing_addresses ${proc}/net/if_inet6 2> /dev/null); do`,
    `    if [ "$(cat "${proc}/sys/net/ipv6/conf/$_pn_dev/accept_ra" 2> /dev/null)" = 1 ]; then _pn_risky=$_pn_dev; fi`,
    "  done",
    '  if [ -n "$_pn_risky" ]; then',
    `    echo "${notice}This server gets its IPv6 route or address from router advertisements on $_pn_risky, which its kernel would drop with IPv6 on in Docker, so visitors over IPv6 reach the app from an address of Docker's. OpsCrew's guide, \\"Visitors over IPv6\\", says what you can do."`,
    "    return 1",
    "  fi",
    ...(approved === undefined
      ? []
      : [
          `  if [ ! -e ${approved} ]${created === undefined ? "" : ` && [ ! -e ${created} ]`}; then`,
          `    echo "${notice}Visitors over IPv6 reach the app from an address of Docker's until you run opscrew provision and approve IPv6 forwarding on this server."`,
          "    return 1",
          "  fi",
        ]),
    "}",
    "public_network() {",
    `  _pn_now=${read('"$1"', "{{.EnableIPv6}}")} || _pn_now=`,
    "  _pn_want=false",
    "  _pn_mark=",
    '  case "${3:-}" in',
    "    no) ;;",
    "    off) _pn_mark=$(docker version --format '{{.Server.Version}}' 2> /dev/null) || _pn_mark= ;;",
    "    *)",
    `      if [ -e ${proc}/net/if_inet6 ]; then`,
    '        if [ "$_pn_now" = true ]; then return 0; fi',
    `        _pn_off=${read('"$1"', `{{index .Labels "${IPV6_OFF_LABEL}"}}`)} || _pn_off=`,
    '        if [ -n "$_pn_off" ] && [ "$_pn_off" = "$(docker version --format \'{{.Server.Version}}\' 2> /dev/null)" ]; then',
    '          if [ "$_pn_now" = false ]; then return 0; fi',
    "        elif _pn_ipv6_here; then",
    '          docker network rm "$1-try" > /dev/null 2>&1 || true',
    '          if docker network create "$1-try" --ipv6 --label "com.docker.compose.project=$2" > /dev/null 2>&1; then',
    '            docker network rm "$1-try" > /dev/null',
    "            _pn_want=true",
    "          else",
    "            _pn_mark=$(docker version --format '{{.Server.Version}}' 2> /dev/null) || _pn_mark=",
    `            echo "${notice}Docker on this server can't make a network with IPv6 (Docker 27 and newer can), so visitors over IPv6 reach the app from an address of Docker's."`,
    "          fi",
    "        fi",
    "      fi",
    "      ;;",
    "  esac",
    '  if [ "$_pn_now" = "$_pn_want" ]; then return 0; fi',
    "  _pn_containers=",
    '  if [ -n "$_pn_now" ]; then',
    '    _pn_containers=$(docker ps -aq --filter "network=$1") || _pn_containers=',
    '    for _pn_c in $_pn_containers; do docker network disconnect -f "$1" "$_pn_c" > /dev/null 2>&1 || true; done',
    '    if ! docker network rm "$1" > /dev/null; then',
    `      echo "${notice}The Docker network $1 could not be replaced, so it stays as it is."`,
    "      _pn_want=keep",
    "    fi",
    "  fi",
    '  _pn_project="com.docker.compose.project=$2"',
    '  if [ "$_pn_want" = true ]; then',
    '    docker network create "$1" --ipv6 --label "$_pn_project" > /dev/null',
    `    if grep -qi '^ENABLED=yes' ${etc}/ufw/ufw.conf 2> /dev/null; then`,
    `      echo "${notice}ufw is on here, and its rules no longer apply over IPv6 to the ports of the network $1, as they never do over IPv4: Docker passes that traffic on before them."`,
    "    fi",
    '  elif [ "$_pn_want" = keep ]; then',
    "    :",
    '  elif [ -n "$_pn_mark" ]; then',
    `    docker network create "$1" --label "$_pn_project" --label "${IPV6_OFF_LABEL}=$_pn_mark" > /dev/null`,
    "  else",
    '    docker network create "$1" --label "$_pn_project" > /dev/null',
    "  fi",
    "  _pn_status=0",
    '  for _pn_c in $_pn_containers; do docker network connect "$1" "$_pn_c" > /dev/null || _pn_status=1; done',
    '  return "$_pn_status"',
    "}",
    "public_network_check() {",
    '  for _pn_c in $(docker ps -q --filter "label=com.docker.compose.project=$2"); do',
    `    _pn_open=$(docker inspect "$_pn_c" --format '{{if not (index .NetworkSettings.Networks "'"$1"'")}}{{range .HostConfig.PortBindings}}{{range .}}{{if or (eq .HostIp "") (eq .HostIp "0.0.0.0") (eq .HostIp "::")}}open{{end}}{{end}}{{end}}{{end}}' 2> /dev/null) || continue`,
    '    if [ -n "$_pn_open" ] && ! docker network connect "$1" "$_pn_c" > /dev/null 2>&1; then',
    `      echo "${notice}A container of $2 that publishes ports is not on the Docker network $1, so its visitors may not reach it: deploy again, and if this stays, restart Docker."`,
    "    fi",
    "  done",
    `  _pn_now=${read('"$1"', "{{.EnableIPv6}}")} || _pn_now=`,
    '  if [ "$_pn_now" != true ]; then return 0; fi',
    '  for _pn_c in $(docker ps -q --filter "network=$1"); do',
    '    _pn_routes=$(docker exec "$_pn_c" cat /proc/net/ipv6_route 2> /dev/null < /dev/null) || continue',
    `    if [ -z "$(printf '%s\\n' "$_pn_routes" | _pn_default_routes)" ]; then`,
    `      echo "${notice}Docker does not publish these ports through the network with IPv6 ($1), so visitors over IPv6 reach the app from an address of Docker's."`,
    '      public_network "$1" "$2" off',
    "      return",
    "    fi",
    "  done",
    "}",
    "public_network_ports() {",
    `  if [ "${read('"$1"', "{{.EnableIPv6}}")}" != true ]; then return 0; fi`,
    '  for _pn_c in $(docker ps -q --filter "network=$1"); do',
    '    if ! docker exec "$_pn_c" cat /proc/net/tcp6 > /dev/null 2>&1 < /dev/null; then',
    `      echo "${notice}OpsCrew could not check in the container $_pn_c whether its public ports answer over IPv6."`,
    "      continue",
    "    fi",
    // Ports published to everyone: one published on a private address takes no visitor from outside.
    `    for _pn_port in $(docker inspect "$_pn_c" --format '{{range $port, $to := .NetworkSettings.Ports}}{{range $to}}{{if eq .HostIp "::"}}{{$port}} {{end}}{{end}}{{end}}'); do`,
    // A socket's state is 0A when it listens on TCP and 07 when it is open on UDP; one on the
    // loopback or on a mapped IPv4 address takes no visitor over IPv6.
    '      _pn_state=0A; if [ "${_pn_port#*/}" = udp ]; then _pn_state=07; fi',
    '      if ! docker exec "$_pn_c" cat "/proc/net/${_pn_port#*/}6" 2> /dev/null < /dev/null | awk -v p="$(printf %04X "${_pn_port%/*}")" -v s="$_pn_state" \'{ split($2, a, ":") } a[2] == p && $4 == s && a[1] != "00000000000000000000000001000000" && a[1] !~ /^0000000000000000FFFF0000/ { found = 1 } END { exit !found }\'; then',
    `        echo "${notice}Nothing listens over IPv6 on the port $_pn_port in $(docker inspect "$_pn_c" --format '{{.Name}}' | tr -d /), so visitors over IPv6 can't use it: make the app listen on :: as well, or remove app.publicPortsIpv6."`,
    "      fi",
    "    done",
    "  done",
    "}",
  ];
}
