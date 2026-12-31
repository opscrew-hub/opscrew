/**
 * The `storage` step (feature 076, plan designs 5 and 7): its plan, and its scripts in a real
 * POSIX shell with the accounts, sshd, Docker and curl stubbed (`getent`, `groupadd`, `useradd`,
 * `usermod`, `passwd`, `id`, `sshd`, `systemctl`, `docker`, `curl`, `stat`), against files under a
 * temporary root.
 */
import { afterEach, describe, expect, it } from "vitest";
import { ed25519PublicKey } from "./__fixtures__/helpers";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { dataVolumeMarker } from "./data-volume";
import { storageServerInspectScript } from "./inspect";
import { parseStorageServer } from "./parse";
import { planStorage } from "./plan";
import { stepScripts } from "./steps";
import type { StorageFacts, StorageInput } from "./storage";
import type { HostPlan } from "./types";

const KEY = ed25519PublicKey();
const FILES = [
  {
    path: "compose.yaml",
    content: "name: opscrew-storage\nservices:\n  caddy:\n    image: caddy\n",
  },
  { path: "Caddyfile", content: "storage.example.com {\n\tfile_server\n}\n" },
  { path: "verifier.mjs", content: "console.log('verifier');\n" },
];
const LINKS: StorageInput = {
  kind: "sftp-links",
  app: "shop",
  server: "files",
  root: "/srv/storage",
  hostname: "storage.example.com",
  networkRange: "10.200.4.0/24",
  publicKey: KEY,
  files: FILES,
};
const S3: StorageInput = {
  kind: "s3",
  app: "shop",
  server: "files",
  root: "/srv/storage",
  hostname: "storage.example.com",
  files: FILES.slice(0, 2),
};
const FRESH: StorageFacts = {
  owner: null,
  user: false,
  edge: false,
  group: { gid: 997, exists: false },
  deploy: { uid: 1000, gid: 1000 },
  allowUsers: [],
  allowGroups: [],
};
const DROP_IN = `# Managed by OpsCrew: the storage server's SFTP login for shop. \`opscrew provision\` rewrites it.
Match User opscrew-sftp
    ChrootDirectory /srv/storage/shop
    ForceCommand internal-sftp -d /files -u 0027 -P symlink,hardlink
    AuthorizedKeysFile /etc/ssh/opscrew-storage/authorized_keys
    AuthenticationMethods publickey
    PasswordAuthentication no
    AllowTcpForwarding no
    X11Forwarding no
    PermitTTY no
    PermitTunnel no
`;

function onlyStep(plan: HostPlan) {
  const [step] = plan.steps;
  if (step === undefined || plan.steps.length !== 1) throw new Error("not one step");
  return step;
}

describe("planStorage", () => {
  it("names the group and its gid, the drop-in's text, the key line and the edge's files", () => {
    const plan = planStorage(FRESH, LINKS);
    expect(plan.purpose).toBe("setup");
    expect(plan.app).toBe("shop");
    expect(plan.findings).toEqual([]);
    const step = onlyStep(plan);
    expect(step).toMatchObject({ id: "storage", scope: "app", state: "change" });
    expect(step.params).toEqual({
      kind: "sftp-links",
      app: "shop",
      server: "files",
      root: "/srv/storage",
      hostname: "storage.example.com",
      gid: 997,
      dropIn: DROP_IN,
      keyLine: `restrict,from="10.200.4.0/24" ${KEY}`,
      "file:compose.yaml": FILES[0]?.content,
      "file:Caddyfile": FILES[1]?.content,
      "file:verifier.mjs": FILES[2]?.content,
    });
    expect(step.title).toBe(
      "Set up the storage server for shop: SFTP for the app from the private network, and the storage edge at https://storage.example.com",
    );
    // The user, the folders with their owners and modes, and where the key and settings go.
    for (const words of [
      "the group opscrew-storage with gid 997",
      "the SFTP user opscrew-sftp",
      "no password, no shell (/usr/sbin/nologin) and home /",
      "/srv/storage/shop (root:root, 0755: the SFTP user's chroot)",
      "/srv/storage/shop/files (opscrew-sftp:opscrew-storage, 0750",
      "/srv/storage-edge (root:root, 0755)",
      "/srv/storage-edge/keys (the deploy user's, 0700",
      "/etc/ssh/opscrew-storage/authorized_keys (root:root, 0644",
      "/etc/ssh/sshd_config.d/20-opscrew-storage.conf",
      "sshd -t",
      "automatic undo",
      "/etc/opscrew/storage.owner",
      "Caddy answers",
    ]) {
      expect(step.reason).toContain(words);
    }
  });

  it("keeps the group's gid when the group is already there", () => {
    const plan = planStorage({ ...FRESH, group: { gid: 1234, exists: true } }, LINKS);
    const step = onlyStep(plan);
    expect(step.params.gid).toBe(1234);
    expect(step.reason).toContain("the group opscrew-storage (gid 1234, already there)");
  });

  it("plans no SFTP user, drop-in or key for s3, and Garage's folder instead", () => {
    const step = onlyStep(planStorage(FRESH, S3));
    expect(step.params).toEqual({
      kind: "s3",
      app: "shop",
      server: "files",
      root: "/srv/storage",
      hostname: "storage.example.com",
      gid: 997,
      "file:compose.yaml": FILES[0]?.content,
      "file:Caddyfile": FILES[1]?.content,
    });
    expect(step.title).toBe(
      "Set up the storage server for shop: the storage edge at https://storage.example.com, in front of Garage",
    );
    expect(step.reason).toContain("/srv/storage/shop/garage (root:root, 0700");
    expect(step.reason).toContain("the Docker network opscrew-storage");
    expect(step.reason).not.toContain("opscrew-sftp");
  });

  it.each([
    [["alice"], [], "AllowUsers alice opscrew-sftp"],
    [[], ["admins"], "AllowGroups admins opscrew-storage"],
    [["alice"], ["admins"], "AllowUsers alice opscrew-sftp; AllowGroups admins opscrew-storage"],
  ])(
    "refuses a server whose sshd has AllowUsers %j or AllowGroups %j, naming the line to add",
    (allowUsers, allowGroups, line) => {
      const plan = planStorage({ ...FRESH, allowUsers, allowGroups }, LINKS);
      expect(onlyStep(plan).state).toBe("blocked");
      expect(plan.findings).toHaveLength(1);
      expect(plan.findings[0]?.code).toBe("storage-sshd-allow");
      expect(plan.findings[0]?.hint).toContain(line);
    },
  );

  it("lets the SFTP user in when AllowUsers or AllowGroups already name it, and ignores them for s3", () => {
    for (const facts of [
      { ...FRESH, allowUsers: ["alice", "opscrew-sftp"] },
      { ...FRESH, allowUsers: ["opscrew-*"] },
      { ...FRESH, allowGroups: ["admins", "opscrew-storage"] },
    ]) {
      expect(onlyStep(planStorage(facts, LINKS)).state).toBe("change");
    }
    expect(onlyStep(planStorage({ ...FRESH, allowUsers: ["alice"] }, S3)).state).toBe("change");
  });

  it("refuses a server whose record names another app", () => {
    const plan = planStorage({ ...FRESH, owner: "blog", user: true, edge: true }, LINKS);
    expect(onlyStep(plan).state).toBe("blocked");
    expect(plan.findings.map((finding) => finding.code)).toEqual(["storage-taken"]);
    expect(plan.findings[0]?.message).toContain('the storage server of the OpsCrew app "blog"');
  });

  it("refuses an SFTP user or an edge folder that no record of this app's owns", () => {
    for (const [facts, words] of [
      [{ ...FRESH, user: true }, "user opscrew-sftp"],
      [{ ...FRESH, edge: true }, "/srv/storage-edge"],
    ] as const) {
      const plan = planStorage(facts, LINKS);
      expect(onlyStep(plan).state).toBe("blocked");
      expect(plan.findings[0]?.code).toBe("storage-not-opscrew");
      expect(plan.findings[0]?.message).toContain(words);
    }
    // This app's own, from an earlier run.
    const again = planStorage({ ...FRESH, owner: "shop", user: true, edge: true }, LINKS);
    expect(onlyStep(again).state).toBe("change");
    // s3 never touches the SFTP user.
    expect(onlyStep(planStorage({ ...FRESH, user: true }, S3)).state).toBe("change");
  });

  it("sets previousKeyLine in planStorage when previousPublicKey is given (L5)", () => {
    const nextKey = ed25519PublicKey();
    const plan = planStorage(FRESH, { ...LINKS, publicKey: nextKey, previousPublicKey: KEY });
    expect(plan.findings).toEqual([]);
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]?.params.keyLine).toContain(nextKey);
    expect(plan.steps[0]?.params.previousKeyLine).toContain(KEY);
  });

  it("refuses bad settings and a server with no free system gid", () => {
    expect(() => planStorage(FRESH, { ...LINKS, networkRange: "10.200.4.1/24" })).toThrow(
      /networkRange/,
    );
    expect(() => planStorage(FRESH, { ...LINKS, publicKey: `${KEY} app@laptop` })).toThrow(
      /publicKey/,
    );
    expect(() => planStorage(FRESH, { ...LINKS, root: "/srv/../etc" })).toThrow(/\.\. segment/);
    expect(() => planStorage(FRESH, { ...LINKS, files: FILES.slice(1) })).toThrow(/compose\.yaml/);
    expect(() =>
      planStorage(FRESH, { ...LINKS, files: [...FILES, { path: "keys", content: "x" }] }),
    ).toThrow(/keys folder/);
    expect(() => planStorage({ ...FRESH, group: null }, LINKS)).toThrow(/no free system group id/);
  });

  it("refuses storage removal with deleteData: true when plan.deleteData is not true, and rejects invalid app or dir (F7)", () => {
    const basePlan: HostPlan = {
      schemaVersion: 1,
      purpose: "undo",
      app: "shop",
      steps: [
        {
          id: "storage",
          title: "Remove storage",
          scope: "app",
          state: "change",
          reason: "test",
          params: { remove: true, app: "shop", dir: "/mnt/files", deleteData: true },
        },
      ],
      findings: [],
    };
    expect(() => stepScripts(basePlan, basePlan.steps[0]!)).toThrow(/deleteData/);
    expect(() => stepScripts({ ...basePlan, deleteData: true }, basePlan.steps[0]!)).not.toThrow();

    const badApp: HostPlan = {
      ...basePlan,
      deleteData: true,
      steps: [
        { ...basePlan.steps[0]!, params: { remove: true, app: "../bad", dir: "/mnt/files" } },
      ],
    };
    expect(() => stepScripts(badApp, badApp.steps[0]!)).toThrow(/storage/);

    const badDir: HostPlan = {
      ...basePlan,
      deleteData: true,
      steps: [{ ...basePlan.steps[0]!, params: { remove: true, app: "shop", dir: "/mnt/../etc" } }],
    };
    expect(() => stepScripts(badDir, badDir.steps[0]!)).toThrow(/storage/);
  });
});

/**
 * The stubs: the accounts in `$S/passwd` and `$S/group`, sshd's effective settings read from the
 * drop-in the step wrote, Docker's network and project in `$S`, and Caddy answering once the
 * project is up.
 */
const STUBS: Record<string, string> = {
  getent: `case "$1" in passwd) f="$S/passwd" ;; group) f="$S/group" ;; *) exit 2 ;; esac
if [ $# -lt 2 ]; then cat "$f" 2>/dev/null; exit 0; fi
grep "^$2:" "$f" 2>/dev/null || exit 2`,
  groupadd: `for a do case "\${prev:-}" in --gid) gid=$a ;; esac; prev=$a; done
printf '%s:x:%s:\\n' "$a" "$gid" >> "$S/group"`,
  useradd: `for a do prev=$a; done
gid=$(grep "^opscrew-storage:" "$S/group" | cut -d: -f3)
printf '%s:x:998:%s::/:/usr/sbin/nologin\\n' "$prev" "$gid" >> "$S/passwd"
touch "$S/locked"`,
  usermod: `touch "$S/locked"`,
  passwd: `if [ -e "$S/locked" ]; then echo "$2 L 2026-12-10 -1 -1 -1 -1"; else echo "$2 P 2026-12-10 0 99999 7 -1"; fi`,
  id: `case "$1" in -u) echo 1000 ;; -g) echo 1001 ;; -gn) echo deploy ;; esac`,
  // sshd -T -C: the drop-in's Match block as sshd reports it; sshd -T: the global AllowUsers lines.
  sshd: `case "$1" in
  -t) [ ! -e "$S/sshd-t-fails" ] ;;
  -T)
    if [ "\${2:-}" != -C ]; then cat "$S/sshd-global" 2>/dev/null; exit 0; fi
    if [ -e "$S/sshd-other-match" ]; then echo 'chrootdirectory none'; exit 0; fi
    awk '/^    / { k = tolower($1); $1 = ""; sub(/^ /, ""); print k " " $0 }' "$S/../etc/ssh/sshd_config.d/20-opscrew-storage.conf"
    ;;
esac`,
  systemctl: `case "$1" in is-active) exit 3 ;; esac`,
  docker: `case "$1 $2" in
  "network inspect") [ -e "$S/net-$3" ] ;;
  "network create") touch "$S/net-$3" ;;
  compose*)
    case "$*" in
      *" up "*)
        if [ -d "$S/../srv/storage-edge/keys" ]; then touch "$S/keys-before-up"; fi
        [ ! -e "$S/up-fails" ] || exit 1
        touch "$S/up" ;;
      *"config --services"*) cat "$S/services" ;;
      *"ps --services"*) if [ -e "$S/up" ]; then cat "$S/services"; fi ;;
    esac ;;
esac`,
  curl: `[ -e "$S/up" ] && [ ! -e "$S/caddy-silent" ] || exit 7
printf 'HTTP/1.1 308 Permanent Redirect\\r\\nLocation: https://storage.example.com/\\r\\nServer: Caddy\\r\\n\\r\\n'`,
  // stat -c '%U:%G:%a' <path>: what the step sets, unless $S/stat says otherwise for the path.
  stat: `o=$(awk -v p="$3" '$1 == p { print $2 }' "$S/stat" 2>/dev/null)
if [ -n "$o" ]; then echo "$o"; exit 0; fi
case "$3" in
  */files) echo opscrew-sftp:opscrew-storage:750 ;;
  */keys) echo deploy:deploy:700 ;;
  */garage) echo root:root:700 ;;
  */authorized_keys) echo root:root:644 ;;
  *) echo root:root:755 ;;
esac`,
};

/** Calls that make or change something; a refused step runs none of them. */
const CHANGES = /^(groupadd|useradd|usermod|chown|sshd -t|docker (network create|compose .* up))\b/;

/** Runs the plan's one step as the apply does (without the dead-man's own scripts). */
function runStep(h: ShellHarness, plan: HostPlan) {
  const scripts = stepScripts(plan, onlyStep(plan));
  const check = h.run(scripts.check);
  if (/^state=in-place$/m.test(check.stdout)) return { state: "in-place", stderr: "" };
  for (const script of [scripts.preApply, scripts.apply, scripts.postApply]) {
    if (script === undefined) continue;
    const result = h.run(script);
    if (result.status !== 0) return { state: "failed", stderr: result.stderr };
  }
  const verify = h.run(scripts.verify);
  return { state: verify.status === 0 ? "changed" : "unverified", stderr: verify.stderr };
}

describe.skipIf(!BASH_AVAILABLE)("the storage step in a real shell", { timeout: 60_000 }, () => {
  let h: ShellHarness | undefined;
  afterEach(() => h?.dispose());

  /** A storage server after the join and the data-volume step: the marked volume, deploy. */
  function harness(services = "caddy\nverifier\n"): ShellHarness {
    const made = new ShellHarness();
    for (const [name, body] of Object.entries(STUBS)) made.stub(name, body);
    made.write("/srv/storage/.opscrew-volume", `${dataVolumeMarker("shop", "files")}\n`);
    made.write(
      "/state/passwd",
      "root:x:0:0:root:/root:/bin/bash\ndeploy:x:1000:1001::/home/deploy:/bin/bash\n",
    );
    made.write("/state/group", "root:x:0:\ndeploy:x:1001:\n");
    made.write("/state/services", services);
    h = made;
    return made;
  }

  const changes = (s: ShellHarness) => s.calls().filter((call) => CHANGES.test(call));
  /** Calls with the harness's root taken out of the paths. */
  const calls = (s: ShellHarness) => s.calls().map((call) => call.replaceAll(s.root, ""));

  it("sets up SFTP and the edge in design 7's order, and a second run changes nothing", () => {
    const s = harness();
    const result = runStep(s, planStorage(FRESH, LINKS));
    expect(result, result.stderr).toMatchObject({ state: "changed" });
    const made = calls(s).filter((call) => CHANGES.test(call));
    expect(made).toEqual([
      "groupadd --system --gid 997 opscrew-storage",
      "useradd --system --gid opscrew-storage --no-create-home --home-dir / --shell /usr/sbin/nologin --password * opscrew-sftp",
      "chown root:root /srv/storage/shop",
      "chown opscrew-sftp:opscrew-storage /srv/storage/shop/files",
      "chown root:root /etc/ssh/opscrew-storage",
      "sshd -t",
      "chown root:root /srv/storage-edge",
      "chown deploy:deploy /srv/storage-edge/keys",
      "docker network create opscrew-storage-public --label com.docker.compose.project=opscrew-storage",
      "docker compose -p opscrew-storage -f /srv/storage-edge/compose.yaml up -d --wait --wait-timeout 300 --remove-orphans --quiet-pull",
    ]);
    expect(calls(s)).toContain("systemctl try-reload-or-restart ssh.service");
    expect(s.read("/etc/opscrew/storage.owner")).toBe("shop\n");
    expect(s.read("/etc/ssh/opscrew-storage/authorized_keys")).toBe(
      `restrict,from="10.200.4.0/24" ${KEY}\n`,
    );
    expect(s.read("/etc/ssh/sshd_config.d/20-opscrew-storage.conf")).toBe(DROP_IN);
    for (const file of FILES) expect(s.read(`/srv/storage-edge/${file.path}`)).toBe(file.content);
    // The keys folder was there before Compose started, so Docker never made it as root.
    expect(s.exists("/state/keys-before-up")).toBe(true);
    expect(s.exists("/srv/storage/shop/files")).toBe(true);
    expect(calls(s)).toContain(
      "curl -s -o /dev/null -D - --max-time 5 -H Host: storage.example.com http://127.0.0.1/",
    );

    s.clearCalls();
    expect(
      runStep(s, planStorage({ ...FRESH, owner: "shop", user: true, edge: true }, LINKS)),
    ).toEqual({ state: "in-place", stderr: "" });
    expect(changes(s)).toEqual([]);

    // Two-key rotation form (L5): writes both keys, reports in-place while both match, then narrows to one.
    const nextKey = ed25519PublicKey();
    const both = { ...LINKS, publicKey: nextKey, previousPublicKey: LINKS.publicKey };
    s.clearCalls();
    expect(
      runStep(s, planStorage({ ...FRESH, owner: "shop", user: true, edge: true }, both)),
    ).toEqual({ state: "changed", stderr: "" });
    const twoKeys = s.read("/etc/ssh/opscrew-storage/authorized_keys");
    expect(twoKeys).toContain(nextKey);
    expect(twoKeys).toContain(LINKS.publicKey);

    s.clearCalls();
    expect(
      runStep(s, planStorage({ ...FRESH, owner: "shop", user: true, edge: true }, both)),
    ).toEqual({ state: "in-place", stderr: "" });
    expect(changes(s)).toEqual([]);

    // Narrow to the new key only.
    const narrowed = { ...LINKS, publicKey: nextKey };
    s.clearCalls();
    expect(
      runStep(s, planStorage({ ...FRESH, owner: "shop", user: true, edge: true }, narrowed)),
    ).toEqual({ state: "changed", stderr: "" });
    const oneKey = s.read("/etc/ssh/opscrew-storage/authorized_keys");
    expect(oneKey).toContain(nextKey);
    expect(oneKey).not.toContain(LINKS.publicKey);
  });

  it("sets up the edge in front of Garage for s3: its folder and network, and no SFTP user", () => {
    const s = harness("caddy\n");
    const result = runStep(s, planStorage(FRESH, S3));
    expect(result, result.stderr).toMatchObject({ state: "changed" });
    expect(calls(s).filter((call) => CHANGES.test(call))).toEqual([
      "groupadd --system --gid 997 opscrew-storage",
      "chown root:root /srv/storage/shop",
      "chown root:root /srv/storage/shop/garage",
      "chown root:root /srv/storage-edge",
      "docker network create opscrew-storage",
      "docker network create opscrew-storage-public --label com.docker.compose.project=opscrew-storage",
      "docker compose -p opscrew-storage -f /srv/storage-edge/compose.yaml up -d --wait --wait-timeout 300 --remove-orphans --quiet-pull",
    ]);
    expect(s.exists("/srv/storage/shop/garage")).toBe(true);
    expect(s.exists("/srv/storage-edge/keys")).toBe(false);
    expect(s.exists("/etc/ssh/sshd_config.d/20-opscrew-storage.conf")).toBe(false);
    expect(s.read("/state/passwd")).not.toContain("opscrew-sftp");
    expect(runStep(s, planStorage({ ...FRESH, owner: "shop", edge: true }, S3)).state).toBe(
      "in-place",
    );
  });

  it.each([
    ["s3", S3],
    ["sftp-links", LINKS],
  ])("makes nothing for %s when the volume's marker is missing", (_, input) => {
    const s = harness();
    s.write("/srv/storage/.opscrew-volume", "");
    const result = runStep(s, planStorage(FRESH, input));
    expect(result.state).toBe("failed");
    expect(result.stderr).toMatch(
      /OpsCrew changed nothing: .*\/srv\/storage\/\.opscrew-volume does not say "opscrew-volume 1 shop files"/,
    );
    expect(changes(s)).toEqual([]);
    expect(s.exists("/srv/storage/shop")).toBe(false);
    expect(s.exists("/etc/opscrew/storage.owner")).toBe(false);
    expect(s.exists("/srv/storage-edge")).toBe(false);
  });

  it.each([
    [
      "a record naming another app",
      (s: ShellHarness) => s.write("/etc/opscrew/storage.owner", "blog\n"),
      /the storage server of the OpsCrew app "blog"/,
    ],
    [
      "an SFTP user with no record",
      (s: ShellHarness) =>
        s.write(
          "/state/passwd",
          `${s.read("/state/passwd")}opscrew-sftp:x:990:990::/home/x:/bin/sh\n`,
        ),
      /the user opscrew-sftp is already on this server, and OpsCrew's record .* does not name "shop"/,
    ],
    [
      "an edge folder with no record",
      (s: ShellHarness) => s.write("/srv/storage-edge/compose.yaml", "services: {}\n"),
      /\/srv\/storage-edge is already on this server, and OpsCrew's record .* does not name "shop"/,
    ],
    [
      "the group with another gid",
      (s: ShellHarness) =>
        s.write("/state/group", `${s.read("/state/group")}opscrew-storage:x:501:\n`),
      /the group opscrew-storage has gid 501, not 997 as planned/,
    ],
  ])("stops on %s before it makes anything", (_, set, message) => {
    const s = harness();
    set(s);
    const result = runStep(s, planStorage(FRESH, LINKS));
    expect(result.state).toBe("failed");
    expect(result.stderr).toMatch(message);
    expect(changes(s)).toEqual([]);
    expect(s.exists("/srv/storage/shop/files")).toBe(false);
  });

  it("puts the previous SSH settings back when the drop-in fails sshd -t or another setting wins", () => {
    for (const [flag, message] of [
      ["sshd-t-fails", /did not pass sshd -t, so OpsCrew put the previous ones back/],
      ["sshd-other-match", /Another SSH setting takes precedence/],
    ] as const) {
      const s = harness();
      s.write(`/state/${flag}`, "");
      // The automatic undo the dead-man switch armed: it puts the previous settings back.
      s.write(
        "/etc/opscrew/deadman/sshd.undo.sh",
        `rm -f "${s.posix("/etc/ssh/sshd_config.d/20-opscrew-storage.conf")}"\n`,
      );
      const result = runStep(s, planStorage(FRESH, LINKS));
      expect(result.state).toBe("failed");
      expect(result.stderr).toMatch(message);
      expect(s.exists("/etc/ssh/sshd_config.d/20-opscrew-storage.conf")).toBe(false);
      expect(calls(s).filter((call) => call.startsWith("docker"))).toEqual([]);
      s.dispose();
    }
  });

  it("stops when Docker Compose fails or Caddy does not answer", () => {
    for (const [flag, message] of [
      ["up-fails", /The storage edge was not up within five minutes/],
      ["caddy-silent", /Caddy on the storage edge did not answer on port 80 within a minute/],
    ] as const) {
      const s = harness();
      s.write(`/state/${flag}`, "");
      const result = runStep(s, planStorage(FRESH, LINKS));
      expect(result.state).toBe("failed");
      expect(result.stderr).toMatch(message);
      s.dispose();
    }
  });

  it("is a change again when a folder's owner or mode drifted", () => {
    const s = harness();
    expect(runStep(s, planStorage(FRESH, LINKS)).state).toBe("changed");
    s.write("/state/stat", `${s.posix("/srv/storage/shop")} root:opscrew-storage:775\n`);
    s.clearCalls();
    const plan = planStorage({ ...FRESH, owner: "shop", user: true, edge: true }, LINKS);
    const check = s.run(stepScripts(plan, onlyStep(plan)).check);
    expect(check.stdout).toMatch(/^state=change$/m);
    expect(changes(s)).toEqual([]);
  });

  it("reads the record, the user, the edge, the group or a free gid, deploy and AllowUsers", () => {
    const s = harness();
    const fresh = s.run(storageServerInspectScript());
    expect(fresh.status, fresh.stderr).toBe(0);
    expect(parseStorageServer(fresh.stdout)).toEqual({
      ...FRESH,
      group: { gid: 999, exists: false },
      deploy: { uid: 1000, gid: 1001 },
    });
    // 999 and 998 are taken: the next free one below them.
    s.write("/state/group", `${s.read("/state/group")}systemd-a:x:999:\nsystemd-b:x:998:\n`);
    expect(parseStorageServer(s.run(storageServerInspectScript()).stdout).group).toEqual({
      gid: 997,
      exists: false,
    });

    expect(runStep(s, planStorage(FRESH, LINKS)).state).toBe("changed");
    s.write(
      "/state/sshd-global",
      "allowusers alice\nallowusers bob@10.0.0.1\nallowgroups admins\n",
    );
    s.clearCalls();
    expect(parseStorageServer(s.run(storageServerInspectScript()).stdout)).toEqual({
      owner: "shop",
      user: true,
      edge: true,
      group: { gid: 997, exists: true },
      deploy: { uid: 1000, gid: 1001 },
      allowUsers: ["alice", "bob@10.0.0.1"],
      allowGroups: ["admins"],
    });
    expect(changes(s)).toEqual([]);
  });
});
