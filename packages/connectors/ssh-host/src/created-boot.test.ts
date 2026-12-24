// Feature 100 (T10020): what makes a created server the app's, and the keys `app` makes for each.
import { randomBytes } from "node:crypto";
import { sha256Hex } from "@opscrew/core";
import { describe, expect, it, onTestFinished } from "vitest";
import { SH_AVAILABLE, shSyntax } from "./__fixtures__/helpers";
import { BASH_AVAILABLE, ShellHarness, type ShellResult } from "./__fixtures__/shell-harness";
import {
  CREATED_SLOTS_SH,
  createdBootId,
  createdServerSetup,
  createdServersList,
} from "./created-boot";
import { createdSlotsText } from "./created-copies";
import { CREATED_BOOT_FIELDS, CREATED_BOOT_FILE, CREATED_COPY_SCRIPT } from "./created-copy";

const key = () => randomBytes(32).toString("base64");
const COPY_KEY = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA${"A".repeat(43)}`;
const PEERS = ["app", "db"].map((name, i) => ({
  name,
  publicKey: key(),
  endpoint: `203.0.113.${i + 1}:51824`,
  allowedIp: `10.200.4.${i + 1}/32`,
  keepalive: 25,
}));

const setup = createdServerSetup({
  app: "shop",
  copyPublicKey: COPY_KEY,
  interface: "wg-opscrew4",
  prefix: 24,
  appAddress: "10.200.4.1",
  peers: PEERS,
});
const file = (path: string) => setup.files.find((f) => f.path === path)?.text ?? "";

describe("what a created server has on top of every server's first boot", () => {
  it("lets only app in, over the private network, and there only to the one command", () => {
    expect(setup.firewall.map((words) => words.join(" "))).toEqual([
      "ufw allow in on wg-opscrew4 from 10.200.4.1 to any port 22 proto tcp",
    ]);
    expect(setup.keyLine).toBe(
      `restrict,command="${CREATED_COPY_SCRIPT} shop ${CREATED_BOOT_FIELDS.service}" ${COPY_KEY} opscrew-copy-control:shop`,
    );
    const rules = file("/usr/local/sbin/opscrew-network-filter-wg-opscrew4")
      .split("\n")
      .filter((line) => /^-[a-z] .* -j /.test(line));
    const to = `-p tcp -m conntrack --ctstate NEW --ctorigdst ${CREATED_BOOT_FIELDS.address} --ctorigdstport 18090 --ctdir ORIGINAL`;
    expect(rules).toEqual([
      `-s 10.200.4.1/32 ${to} -j ACCEPT`,
      `${to} -j DROP`,
      expect.stringMatching(/ --ctdir ORIGINAL -j DROP$/),
      // The address that gives the first-boot file away, for the app's containers.
      "-d 169.254.0.0/16 -j DROP",
    ]);
  });

  it("opens every tunnel itself, and keeps its key where only root reads it", () => {
    const conf = file("/etc/wireguard/wg-opscrew4.conf");
    expect(conf).toContain(`Address = ${CREATED_BOOT_FIELDS.address}/24\n`);
    expect(conf.match(/^Endpoint = .*$/gm)).toEqual(PEERS.map((p) => `Endpoint = ${p.endpoint}`));
    expect(conf.match(/^PersistentKeepalive = 25$/gm)).toHaveLength(2);
    expect(conf).not.toContain(CREATED_BOOT_FIELDS.privateKey);
    const secret = setup.files.filter((f) => f.text.includes(CREATED_BOOT_FIELDS.privateKey));
    expect(secret.map((f) => [f.path, f.mode])).toEqual([
      ["/etc/wireguard/wg-opscrew4.key", "0600"],
    ]);
  });

  it("starts nothing by itself after a restart, and says which file made it", () => {
    expect(file("/etc/tmpfiles.d/opscrew-created.conf")).toBe(
      "d /run/opscrew-created 0755 deploy deploy -\n",
    );
    expect(file(CREATED_BOOT_FILE)).toBe(`${CREATED_BOOT_FIELDS.boot}\n`);
  });

  it.runIf(SH_AVAILABLE)("has scripts that are plain sh", () => {
    for (const { path, text } of setup.files.filter((f) => f.text.startsWith("#!"))) {
      expect([path, shSyntax(text)]).toEqual([path, { ok: true, stderr: "" }]);
    }
  });
});

const SECRETS = "/etc/opscrew/controllers/shop";
const TABLE = "/srv/apps/shop/.controllers/created.slots";
const SERVERS = [
  { name: "web-2", address: "10.200.4.7", service: "app" },
  { name: "w-2", address: "10.200.4.8", service: "mailer" },
];
const TEMPLATE = `#cloud-config
# ${CREATED_BOOT_FIELDS.address} runs ${CREATED_BOOT_FIELDS.service}, ${CREATED_BOOT_FIELDS.service} & no other
key: ${CREATED_BOOT_FIELDS.privateKey}
boot: ${CREATED_BOOT_FIELDS.boot}
`;

/** `app`, with a fake WireGuard: a public key is what a private one gives by a hash. */
class App {
  readonly h = new ShellHarness();
  template = TEMPLATE;

  constructor() {
    onTestFinished(() => this.h.dispose());
    this.h.stub(
      "wg",
      `case "$1" in
  genkey) head -c 32 /dev/urandom | base64 ;;
  pubkey) printf '%s=\\n' "$(sha256sum | cut -c 1-43)" ;;
esac`,
    );
    // Root owns what it makes; who else could is a matter of the modes.
    this.h.stub(
      "stat",
      `if [ -f "$3" ]; then echo "$(cat "$S/mode" 2>/dev/null || echo 0:600)"; fi`,
      {
        log: false,
      },
    );
    this.h.write(`${SECRETS}/.keep`, "");
    this.h.write(`${TABLE}.keep`, "");
  }

  run(what: "make_slots" | "slots_right", retired = ""): ShellResult {
    this.h.write(`${SECRETS}/first-boot.template`, this.template);
    return this.h.run(`set -eu
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
fail() { echo "$1" >&2; exit 1; }
SECRETS_DIR=${SECRETS} TEMPLATE=${SECRETS}/first-boot.template TABLE_FILE=${TABLE}
TEMPLATE_SHA=${sha256Hex(this.template)} SERVERS='${createdServersList(SERVERS)}' RETIRE='${retired}'
${CREATED_SLOTS_SH}
${what}`);
  }
  make(retired?: string): void {
    expect(this.run("make_slots", retired)).toEqual({ status: 0, stdout: "", stderr: "" });
  }
  get right(): boolean {
    return this.run("slots_right").status === 0;
  }
  secret(name: string): string {
    return (this.h.read(`${SECRETS}/${name}`) ?? "").trim();
  }
}

describe.runIf(BASH_AVAILABLE)("the keys and the first-boot files on app", () => {
  it("makes a key for each server, and puts it into that server's file only", () => {
    const app = new App();
    expect(app.right).toBe(false);
    app.make();
    const ids = SERVERS.map(({ name, address, service }) => {
      const publicKey = app.secret(`slot-${name}.pub`);
      const boot = createdBootId({
        templateSha256: sha256Hex(TEMPLATE),
        address,
        service,
        publicKey,
      });
      expect(app.h.read(`${SECRETS}/first-boot-${name}`)).toBe(`#cloud-config
# ${address} runs ${service}, ${service} & no other
key: ${app.secret(`slot-${name}.key`)}
boot: ${boot}
`);
      return { name, address, service, boot };
    });
    expect(app.h.read(TABLE)).toBe(createdSlotsText(ids));
    expect(app.right).toBe(true);
    const [web, worker] = SERVERS.map(({ name }) => app.secret(`slot-${name}.key`));
    expect(web).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(web).not.toBe(worker);
    // Never an argument, which every user of the server could read.
    expect(app.h.calls().every((call) => /^wg (genkey|pubkey)$/.test(call))).toBe(true);
    expect(app.h.read(TABLE)).not.toContain(web);
  });

  it("keeps a key as long as it isn't given up", () => {
    const app = new App();
    app.make();
    const before = SERVERS.map(({ name }) => app.secret(`slot-${name}.pub`));
    app.template = `${TEMPLATE}more: yes\n`;
    expect(app.right).toBe(false);
    app.make();
    expect(app.right).toBe(true);
    expect(SERVERS.map(({ name }) => app.secret(`slot-${name}.pub`))).toEqual(before);
    // One is given up, and only once: the step can run again after it was cut off.
    const [web = ""] = before;
    expect(app.run("slots_right", web).status).not.toBe(0);
    app.make(web);
    const after = SERVERS.map(({ name }) => app.secret(`slot-${name}.pub`));
    expect(after[0]).not.toBe(web);
    expect(after[1]).toBe(before[1]);
    app.make(web);
    expect(SERVERS.map(({ name }) => app.secret(`slot-${name}.pub`))).toEqual(after);
  });

  it("isn't right with a file that was changed, is gone, or that others can read", () => {
    const app = new App();
    app.make();
    for (const path of [`${SECRETS}/first-boot-web-2`, `${SECRETS}/slot-w-2.pub`, TABLE]) {
      const was = app.h.read(path) ?? "";
      app.h.write(path, `${was}#\n`);
      expect([path, app.right]).toEqual([path, false]);
      app.h.write(path, was);
    }
    expect(app.right).toBe(true);
    app.h.write("/state/mode", "0:644\n");
    expect(app.right).toBe(false);
  });
});
