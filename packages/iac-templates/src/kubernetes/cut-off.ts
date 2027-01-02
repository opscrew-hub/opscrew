/**
 * The proof that a Pod which is about to open a snapshot is cut off from the network (feature 125, D9).
 * It can't tell a closed network from an address that is down, so a second Pod on the same node, the
 * control, which no such policy chooses, asks the same addresses at the same moment. The two share one
 * small folder, without the snapshot's files, and need nothing of the cluster's API.
 */

/** What the two Pods ask for, by its name in their folder. */
export const CUT_OFF_ADDRESSES = {
  copies: "the place of the copies",
  api: "the cluster's API server",
  dns: "the cluster's DNS",
  database: "the app's own database",
} as const;
export type CutOffAddress = keyof typeof CUT_OFF_ADDRESSES;

/** The line of {@link cutOffScript} that says which addresses the Pod still reached, or none. */
export const CUT_OFF_RESULT = "opscrew-cut-off";

/** How often in a row the Pod must be refused, and how long a new policy may take to apply. */
const ROUNDS = 3;
const APPLIES_SECONDS = 60;
/** How long the control may take to start, and the longest the two go on. */
const CONTROL_SECONDS = 240;

/**
 * Asks each line `<name> <tcp|udp> <address> <port>` of the file `$1`, all at once, and prints the names of
 * those that answer. DNS gets a real question over UDP; any answer to it counts, also that there is no such name.
 */
const ASK = [
  "ask() {",
  "  while read -r name how at port; do",
  '    case "$how" in',
  `      udp) { timeout 3 nslookup -type=a kubernetes.default.svc.cluster.local "$at" 2> /dev/null | grep -Eq "^Name:|server can.t find" && echo "$name"; } & ;;`,
  '      *) { nc -z -w 3 "$at" "$port" 2> /dev/null && echo "$name"; } & ;;',
  "    esac",
  '  done < "$1"',
  "  wait",
  "}",
].join("\n");

/**
 * What the control runs in `folder`. `copies` is the file there with the address and port of the place of
 * the copies, and `databases` are the names and ports of the app's live databases. For each round the
 * other Pod starts, it writes what to ask, asks it, and writes what answered.
 */
export function controlScript(
  folder: string,
  copies: string,
  databases: readonly { host: string; port: number }[],
): string {
  return [
    ASK,
    `cd ${folder} || exit 1`,
    "addresses() {",
    `  echo "copies tcp $(cat ${copies})"`,
    '  echo "api tcp $KUBERNETES_SERVICE_HOST $KUBERNETES_SERVICE_PORT"',
    `  echo "dns udp $(awk '/^nameserver/ { print $2; exit }' /etc/resolv.conf) 53"`,
    ...databases.map(
      ({ host, port }) =>
        `  at="$(getent ahostsv4 ${host} | awk '{ print $1; exit }')"; [ -z "$at" ] || echo "database tcp $at ${port}"`,
    ),
    "}",
    "end=$(($(date +%s) + 600)) last=0",
    'while [ ! -e over ] && [ "$(date +%s)" -lt "$end" ]; do',
    "  round=$(cat round 2> /dev/null || echo 0)",
    '  if [ "$round" = "$last" ]; then sleep 1; continue; fi',
    // Whole files only: the other Pod reads them as soon as they are there.
    '  addresses > new && mv new "ask-$round"',
    '  ask "ask-$round" > new && mv new "reached-$round"',
    "  last=$round",
    "done",
  ].join("\n");
}

/**
 * What the Pod that will open the data runs first, in the same `folder`. It passes after {@link ROUNDS}
 * rounds in a row in which it reached nothing and the control reached something else than the app's own
 * database, whose policy refuses the drill anyway. It fails with the line {@link CUT_OFF_RESULT} when it
 * still reached something a minute after the first round, or when nothing could prove that it didn't.
 */
export function cutOffScript(folder: string): string {
  return [
    ASK,
    `cd ${folder} || exit 1`,
    `finish() { touch over; [ "$1" = 0 ] || echo "${CUT_OFF_RESULT}$reached"; exit "$1"; }`,
    // What an earlier container of this Pod left.
    "rm -f over round ask-* reached-*",
    "round=0 alone=0 reached= since=",
    `end=$(($(date +%s) + ${CONTROL_SECONDS}))`,
    `while [ "$alone" -lt ${ROUNDS} ]; do`,
    "  round=$((round + 1))",
    "  echo $round > new && mv new round",
    '  until [ -e "ask-$round" ]; do [ "$(date +%s)" -lt "$end" ] || finish 1; sleep 1; done',
    // The control has the network, so its files are only text here, and no way to another file.
    '  [ ! -L "ask-$round" ] || finish 1',
    "  since=${since:-$(date +%s)}",
    `  reached="$(ask "ask-$round" | sort -u | sed 's/^/ /' | tr -d '\\n')"`,
    '  until [ -e "reached-$round" ]; do [ "$(date +%s)" -lt "$end" ] || finish 1; sleep 1; done',
    '  [ ! -L "reached-$round" ] || finish 1',
    '  if [ -z "$reached" ] && grep -qv "^database$" "reached-$round"; then alone=$((alone + 1)); else alone=0; fi',
    `  [ "$alone" -gt 0 ] || [ $(($(date +%s) - since)) -lt ${APPLIES_SECONDS} ] || finish 1`,
    "done",
    "finish 0",
  ].join("\n");
}

/** What a Pod that isn't proved to be cut off still reached by its `log`; undefined when it says nothing. */
export function stillReached(log: string): CutOffAddress[] | undefined {
  const line = new RegExp(`^${CUT_OFF_RESULT}((?: [a-z]+)*)$`, "m").exec(log);
  if (line === null) return undefined;
  const names = (line[1] ?? "").split(" ").filter((name) => name in CUT_OFF_ADDRESSES);
  return names as CutOffAddress[];
}
