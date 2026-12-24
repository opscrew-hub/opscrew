// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * What makes a server the pool created one of the app's (feature 100, T10020; ADR 0042, amendment of
 * 2026-12-23, points 9 and 10): its place on the private network, who may reach it, and the one
 * command `app` can run there. iac-templates puts it in the first-boot file every server of OpsCrew's
 * gets.
 *
 * The file is a template: `app` fills in `CREATED_BOOT_FIELDS` for each slot, since only `app` has
 * the slots' keys. A slot's key is the only secret in it. At the provider it can be read as long
 * as the server exists: from its metadata address, which the server's containers can't reach, and in
 * what the provider keeps of the create.
 */
import { sha256Hex } from "@opscrew/core";
import { AUTOSCALE_COPY_PROXY_PORT } from "./constants";
import { COPY_CONTROL_SCRIPT, renderCopyControlScript } from "./copy-control";
import {
  CREATED_BOOT_FIELDS,
  CREATED_BOOT_FILE,
  CREATED_COPY_SCRIPT,
  CREATED_RUN_DIR,
  createdCopyKeyLine,
  renderCreatedCopyScript,
} from "./created-copy";
import {
  NETWORK_DROP_IN,
  type NetworkStepParams,
  networkConfig,
  networkConfigPath,
  networkDropIn,
  networkKeyPath,
  networkPort,
  networkUnit,
} from "./network";
import {
  NETWORK_FILTER_UNIT,
  NETWORK_FILTER_UNIT_TEXT,
  networkFilterDropIn,
  networkFilterDropInPath,
  networkFilterScript,
  networkFilterScriptPath,
  networkFilterService,
} from "./network-filter";
import { AppNameSchema } from "./types";

/** Every address a provider answers with a server's metadata at, the first-boot file among it. */
const METADATA_RANGE = "169.254.0.0/16";

/** What {@link createdServerSetup} is made from. */
export interface CreatedServerOptions {
  app: string;
  /** The public half of the key `app` reaches its copies with. */
  copyPublicKey: string;
  /** The app's WireGuard interface, the same on each of its servers. */
  interface: string;
  /** The length of the network's prefix, such as 24. */
  prefix: number;
  /** The private address of `app`, the only one that may open a connection to the server. */
  appAddress: string;
  /** `app` and each server with a service the copies use: the server opens every tunnel. */
  peers: NetworkStepParams["peers"];
}

/** What a created server's first-boot file has on top of every server's (`CreatedServerSetup` in iac-templates). */
export interface CreatedServerSetup {
  /** The only line in the deploy user's `authorized_keys`. */
  keyLine: string;
  /** What the server runs, `app` or a worker: one of {@link CREATED_BOOT_FIELDS}. */
  service: string;
  packages: string[];
  files: { path: string; mode: string; text: string }[];
  /** Before Docker is installed: it starts only once the private network's filter is there. */
  first: string[][];
  /** ufw's rules, in place of the one that lets every address reach SSH. */
  firewall: string[][];
  /** Once the apps' folders are there. */
  last: string[][];
}

/** {@link CreatedServerSetup} for every slot of an app, with {@link CREATED_BOOT_FIELDS} in it. */
export function createdServerSetup(o: CreatedServerOptions): CreatedServerSetup {
  const { address, service, privateKey, boot } = CREATED_BOOT_FIELDS;
  const iface = o.interface;
  const app = AppNameSchema.parse(o.app);
  const network: NetworkStepParams = {
    interface: iface,
    address: `${address}/${o.prefix}`,
    port: networkPort(iface),
    // Only the step's own check on a kept server reads it.
    publicKey: "",
    peers: o.peers,
    otherInterfaces: [],
    sshPort: 22,
    localPorts: [],
  };
  const filter = {
    interface: iface,
    address,
    rules: [{ port: AUTOSCALE_COPY_PROXY_PORT, sources: [o.appAddress] }],
  };
  const tmpfiles = "/etc/tmpfiles.d/opscrew-created.conf";
  const text = (path: string, content: string, mode = "0644") => ({ path, mode, text: content });
  return {
    keyLine: createdCopyKeyLine(o.copyPublicKey, app, service),
    service,
    packages: ["wireguard-tools"],
    files: [
      text(COPY_CONTROL_SCRIPT, renderCopyControlScript({ workers: true }), "0755"),
      text(CREATED_COPY_SCRIPT, renderCreatedCopyScript(), "0755"),
      text(CREATED_BOOT_FILE, `${boot}\n`),
      // Made again, empty, by each start of the server: without it no copy starts there by itself.
      text(tmpfiles, `d ${CREATED_RUN_DIR} 0755 deploy deploy -\n`),
      text(networkKeyPath(iface), `${privateKey}\n`, "0600"),
      text(networkConfigPath(iface), networkConfig(network), "0600"),
      text(NETWORK_DROP_IN, networkDropIn([iface])),
      text(
        networkFilterScriptPath(iface),
        // The app's containers never reach the address that gives the first-boot file away.
        networkFilterScript(filter, [`-d ${METADATA_RANGE} -j DROP`]),
        "0755",
      ),
      text(NETWORK_FILTER_UNIT, NETWORK_FILTER_UNIT_TEXT),
      text(networkFilterDropInPath(iface), networkFilterDropIn(iface)),
    ],
    first: [
      ["chmod", "0700", "/etc/wireguard"],
      ["systemd-tmpfiles", "--create", tmpfiles],
      ["systemctl", "daemon-reload"],
      ["systemctl", "enable", "--now", networkUnit(iface)],
      ["systemctl", "enable", networkFilterService(iface)],
    ],
    firewall: [`ufw allow in on ${iface} from ${o.appAddress} to any port 22 proto tcp`.split(" ")],
    last: [["install", "-d", "-m", "0750", "-o", "deploy", "-g", "deploy", `/srv/apps/${app}`]],
  };
}

/**
 * Which first-boot file makes a slot's server, as one SHA-256: `app` works out the same in
 * {@link CREATED_SLOTS_SH}. A server made by another one is replaced.
 */
export function createdBootId(o: {
  templateSha256: string;
  address: string;
  service: string;
  publicKey: string;
}): string {
  return sha256Hex(`${o.templateSha256} ${o.address} ${o.service} ${o.publicKey}\n`);
}

/** A server the pool may have, as the pool's step takes it to `app`. */
export interface CreatedServer {
  name: string;
  address: string;
  /** `app`, or a worker's name. */
  service: string;
}

/** `<name>:<address>:<service>` for each server, for the shell below. */
export function createdServersList(servers: readonly CreatedServer[]): string {
  return servers.map((s) => `${s.name}:${s.address}:${s.service}`).join(" ");
}

/**
 * Root's part on `app`, for the servers in `$SERVERS` ({@link createdServersList}): each has a key of
 * its own in `$SECRETS_DIR`, the first-boot file filled in from `$TEMPLATE` beside it, and a line in
 * `$TABLE_FILE`. A key in `$RETIRE` is replaced. `slots_right` says whether all of it is there;
 * `make_slots` makes it. A key goes from its file to awk's environment, which only root can read,
 * and is never an argument.
 */
export const CREATED_SLOTS_SH = `slot_of() {
  NAME=\${1%%:*} SERVICE=\${1##*:} ADDRESS=\${1#*:}
  ADDRESS=\${ADDRESS%%:*}
  KEY="$SECRETS_DIR/slot-$NAME.key" PUB="$SECRETS_DIR/slot-$NAME.pub" FIRST_BOOT="$SECRETS_DIR/first-boot-$NAME"
}
mine() { [ -f "$1" ] && [ ! -L "$1" ] && [ "$(stat -c %u:%a "$1" 2>/dev/null)" = 0:600 ]; }
# Its public key, or nothing when it has none yet or this one is given up.
public_of() {
  mine "$KEY" || return 0
  _po=$(wg pubkey < "$KEY" 2>/dev/null) || return 0
  case " $RETIRE " in *" $_po "*) ;; *) printf '%s' "$_po" ;; esac
}
boot_id() { printf '%s %s %s %s\\n' "$TEMPLATE_SHA" "$ADDRESS" "$SERVICE" "$PUBLIC" | sha256sum | cut -d ' ' -f 1; }
fill_boot() {
  SLOT_KEY=$(cat "$KEY") SLOT_ADDRESS=$ADDRESS SLOT_SERVICE=$SERVICE SLOT_BOOT=$BOOT awk '{
    gsub(/${CREATED_BOOT_FIELDS.address}/, ENVIRON["SLOT_ADDRESS"])
    gsub(/${CREATED_BOOT_FIELDS.service}/, ENVIRON["SLOT_SERVICE"])
    gsub(/${CREATED_BOOT_FIELDS.privateKey}/, ENVIRON["SLOT_KEY"])
    gsub(/${CREATED_BOOT_FIELDS.boot}/, ENVIRON["SLOT_BOOT"])
    print
  }' "$TEMPLATE"
}
slots_right() {
  _sr=""
  for _item in $SERVERS; do
    slot_of "$_item"
    PUBLIC=$(public_of)
    if [ -z "$PUBLIC" ] || ! mine "$FIRST_BOOT" || [ "$(cat "$PUB" 2>/dev/null)" != "$PUBLIC" ]; then return 1; fi
    BOOT=$(boot_id)
    [ "$(fill_boot | sha256sum)" = "$(sha256sum < "$FIRST_BOOT")" ] || return 1
    _sr="$_sr$NAME $ADDRESS $SERVICE $BOOT
"
  done
  [ "$(cat "$TABLE_FILE" 2>/dev/null)" = "created 1
\${_sr}end" ]
}
make_slots() {
  command -v wg >/dev/null 2>&1 || fail "WireGuard isn't on app yet, and the servers on demand need it: run opscrew provision, which sets up the private network first."
  _ms=""
  for _item in $SERVERS; do
    slot_of "$_item"
    PUBLIC=$(public_of)
    if [ -z "$PUBLIC" ]; then
      wg genkey > "$KEY.new" || fail "No key could be made for $NAME."
      PUBLIC=$(wg pubkey < "$KEY.new") || fail "No key could be made for $NAME."
      mv -f "$KEY.new" "$KEY"
    fi
    BOOT=$(boot_id)
    printf '%s\\n' "$PUBLIC" > "$PUB.new"
    mv -f "$PUB.new" "$PUB"
    fill_boot > "$FIRST_BOOT.new"
    mv -f "$FIRST_BOOT.new" "$FIRST_BOOT"
    _ms="$_ms$NAME $ADDRESS $SERVICE $BOOT
"
  done
  _table=$(mktemp "\${TABLE_FILE%/*}/.opscrew.XXXXXX")
  printf 'created 1\\n%send\\n' "$_ms" > "$_table"
  chmod 0644 "$_table"
  mv -f "$_table" "$TABLE_FILE"
}`;
