// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { appPublicNetwork, publicNetworkShell } from "./public-network";

// Each case starts shells, which a busy computer does slowly.
vi.setConfig({ testTimeout: 60_000 });

const ZERO = "0".repeat(32);
const route = (flags: string, dev: string) =>
  `${ZERO} 00 ${ZERO} 00 fe800000000000000000000000000001 00000400 00000001 00000000 ${flags} ${dev.padStart(8)}\n`;
const LOOPBACK = `${ZERO} 00 ${ZERO} 00 ${ZERO} ffffffff 00000001 00000000 00200200       lo\n`;
const STATIC = "00000003";
const ADVERTISED = "00450003";

/** A fake `docker`: each network a file (its IPv6, then its labels), each attached container one. */
const DOCKER = `#!/bin/sh
S="$FAKE"
echo "$*" >> "$S/calls"
case "$1 $2" in
  "network inspect")
    [ -f "$S/net/$3" ] || { echo; exit 1; }
    case "$5" in
      *EnableIPv6*) head -n 1 "$S/net/$3" ;;
      *) sed -n 's/^dev.opscrew.ipv6-off=//p' "$S/net/$3" ;;
    esac ;;
  "network create")
    name="$3"; shift 3; ipv6=false; labels=
    while [ $# -gt 0 ]; do
      case "$1" in
        --ipv6) [ ! -f "$S/no-ipv6" ] || exit 1; ipv6=true; shift ;;
        --label) labels="$labels$2
"; shift 2 ;;
      esac
    done
    { echo "$ipv6"; printf '%s' "$labels"; } > "$S/net/$name" ;;
  "network rm") [ ! -f "$S/in-use" ] || exit 1; rm "$S/net/$3" ;;
  "network connect") [ ! -f "$S/no-connect" ] || exit 1; echo "$4" >> "$S/on-$3" ;;
  "network disconnect") rm -f "$S/on-$4" ;;
  "ps -q") case "$4" in
      label=*) [ ! -f "$S/project" ] || cat "$S/project" ;;
      *) [ ! -f "$S/on-\${4#network=}" ] || cat "$S/on-\${4#network=}" ;;
    esac ;;
  "ps -aq") [ ! -f "$S/on-\${4#network=}" ] || cat "$S/on-\${4#network=}" ;;
  "version --format") echo "\${FAKE_VERSION:-29.1.0}" ;;
  "inspect "*) case "$4" in
      *PortBindings*) if ! grep -qx "$2" "$S/on-shop-public" 2> /dev/null; then echo open; else echo; fi ;;
      *Settings.Ports*) cat "$S/ports-$2" ;;
      *) echo "/shop-$2-1" ;;
    esac ;;
  "exec "*) f="$S/\${4##*/}-$2"; [ "$4" != /proc/net/ipv6_route ] || f="$S/routes-$2"
    [ -f "$f" ] || exit 126; cat "$f" ;;
esac
`;

function server(
  o: { routes?: string; forwarding?: boolean; acceptRa?: string; addresses?: string } = {},
) {
  const root = mkdtempSync(join(process.env.OPSCREW_TEST_TMP ?? tmpdir(), "opscrew-public-net-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const at = (path: string) => join(root, path).replaceAll("\\", "/");
  const put = (path: string, text: string) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  put("bin/docker", DOCKER);
  chmodSync(join(root, "bin/docker"), 0o755);
  mkdirSync(join(root, "net"));
  if (o.routes !== undefined) {
    put("proc/net/if_inet6", o.addresses ?? "");
    put("proc/net/ipv6_route", o.routes + LOOPBACK);
    put("proc/sys/net/ipv6/conf/all/forwarding", o.forwarding === true ? "1\n" : "0\n");
    put("proc/sys/net/ipv6/conf/eth0/accept_ra", `${o.acceptRa ?? "1"}\n`);
  }
  return {
    path: root,
    put,
    run(call: string, env: Record<string, string> = {}, approved?: string, created?: string) {
      writeFileSync(join(root, "calls"), "");
      const res = spawnSync("sh", ["-s"], {
        input: [
          "set -eu",
          ...publicNetworkShell({
            proc: at("proc"),
            etc: at("etc"),
            ...(approved === undefined ? {} : { approved: at(approved) }),
            ...(created === undefined ? {} : { created: at(created) }),
          }),
          call,
          "echo done",
        ].join("\n"),
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${join(root, "bin")}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
          FAKE: at("."),
          ...env,
        },
      });
      expect(res.stderr).toBe("");
      expect(res.stdout.endsWith("done\n")).toBe(true);
      return res.stdout.slice(0, -"done\n".length);
    },
    networks: () =>
      Object.fromEntries(
        readdirSync(join(root, "net")).map((name) => [
          name,
          readFileSync(join(root, "net", name), "utf8")
            .trim()
            .split("\n"),
        ]),
      ),
    attached: (name: string) =>
      existsSync(join(root, `on-${name}`))
        ? readFileSync(join(root, `on-${name}`), "utf8")
            .trim()
            .split("\n")
        : [],
    calls: () => readFileSync(join(root, "calls"), "utf8"),
  };
}

const PROJECT = "com.docker.compose.project=shop";
const ENSURE = "public_network shop-public shop";
const CHECK = "public_network_check shop-public shop";

describe("public_network", () => {
  it("names an app's own network after the app", () => {
    expect(appPublicNetwork("shop")).toBe("shop-public");
  });

  it("has IPv6 where the server has an IPv6 route of its own, and is kept afterwards", () => {
    const s = server({ routes: route(STATIC, "eth0") });
    expect(s.run(ENSURE)).toBe("");
    expect(s.networks()).toEqual({ "shop-public": ["true", PROJECT] });
    s.run(ENSURE);
    expect(s.calls()).not.toMatch(/create|network rm/);
  });

  it("has none, without a word, where the server has no IPv6 or no route to the internet over it", () => {
    for (const s of [server(), server({ routes: "" })]) {
      expect(s.run(ENSURE)).toBe("");
      expect(s.networks()).toEqual({ "shop-public": ["false", PROJECT] });
      s.run(ENSURE);
      expect(s.calls()).not.toMatch(/create|network rm/);
    }
  });

  it("leaves IPv6 out where forwarding would cost the server its advertised route, and says so", () => {
    const s = server({ routes: route(ADVERTISED, "eth0") });
    expect(s.run(ENSURE)).toMatch(/^::notice::This server gets its IPv6 route .* on eth0, /);
    expect(s.networks()).toEqual({ "shop-public": ["false", PROJECT] });
  });

  it("has IPv6 with an advertised route the kernel keeps: accept_ra 2, or forwarding already on", () => {
    for (const o of [{ acceptRa: "2" }, { forwarding: true }]) {
      const s = server({ routes: route(ADVERTISED, "eth0"), ...o });
      expect(s.run(ENSURE)).toBe("");
      expect(s.networks()["shop-public"]?.[0]).toBe("true");
    }
  });

  it("leaves IPv6 out where an address the kernel made from advertisements would expire", () => {
    const address = (flags: string) =>
      `20010db8000000000000000000000020 02 40 00 ${flags}     eth0\nfe800000000000000000000000000001 02 40 20 80     eth0\n`;
    const routes = route(STATIC, "eth0");
    expect(server({ routes, addresses: address("00") }).run(ENSURE)).toMatch(
      /^::notice::This server gets its IPv6 route or address from router advertisements on eth0, /,
    );
    // One with no end, one a network manager keeps, and one the kernel goes on renewing.
    for (const o of [
      { addresses: address("80") },
      { addresses: address("00"), acceptRa: "0" },
      { addresses: address("00"), acceptRa: "2" },
    ]) {
      const s = server({ routes, ...o });
      expect(s.run(ENSURE)).toBe("");
      expect(s.networks()["shop-public"]?.[0]).toBe("true");
    }
  });

  it("turns IPv6 on for a server the user owns only once that is approved, or forwarding is on", () => {
    const s = server({ routes: route(STATIC, "eth0") });
    expect(s.run(ENSURE, {}, "approved")).toMatch(/opscrew provision and approve IPv6 forwarding/);
    expect(s.networks()).toEqual({ "shop-public": ["false", PROJECT] });
    expect(s.calls()).not.toContain("--ipv6");
    s.put("approved", "");
    expect(s.run(ENSURE, {}, "approved")).toBe("");
    expect(s.networks()["shop-public"]?.[0]).toBe("true");
    const on = server({ routes: route(STATIC, "eth0"), forwarding: true });
    expect(on.run(ENSURE, {}, "approved")).toBe("");
    expect(on.networks()["shop-public"]?.[0]).toBe("true");
  });

  it("needs no approval on a server OpsCrew created, told apart on the server", () => {
    const s = server({ routes: route(STATIC, "eth0") });
    expect(s.run(ENSURE, {}, "approved", "mark")).toMatch(/approve IPv6 forwarding/);
    expect(s.calls()).not.toContain("--ipv6");
    s.put("mark", "");
    expect(s.run(ENSURE, {}, "approved", "mark")).toBe("");
    expect(s.networks()["shop-public"]?.[0]).toBe("true");
  });

  it("starts over after a deploy cut off at its trial", () => {
    const s = server({ routes: route(STATIC, "eth0") });
    s.put("net/shop-public-try", "true\n");
    expect(s.run(ENSURE)).toBe("");
    expect(s.networks()).toEqual({ "shop-public": ["true", PROJECT] });
    expect(s.calls()).toContain(`create shop-public-try --ipv6 --label ${PROJECT}`);
  });

  it("says once that ufw's rules stop applying over IPv6, where ufw is on", () => {
    const s = server({ routes: route(STATIC, "eth0") });
    s.put("etc/ufw/ufw.conf", "ENABLED=yes\nLOGLEVEL=low\n");
    expect(s.run(ENSURE)).toMatch(/^::notice::ufw is on here, .*\n$/);
    expect(s.run(ENSURE)).toBe("");
    const off = server({ routes: route(STATIC, "eth0") });
    off.put("etc/ufw/ufw.conf", "ENABLED=no\n");
    expect(off.run(ENSURE)).toBe("");
  });

  it("goes without IPv6 with a Docker that can't make such a network, until its version changes", () => {
    const s = server({ routes: route(STATIC, "eth0") });
    s.put("no-ipv6", "");
    expect(s.run(ENSURE)).toMatch(
      /^::notice::Docker on this server can't make a network with IPv6/,
    );
    expect(s.networks()).toEqual({
      "shop-public": ["false", PROJECT, "dev.opscrew.ipv6-off=29.1.0"],
    });
    expect(s.run(ENSURE)).toBe("");
    rmSync(join(s.path, "no-ipv6"));
    s.run(ENSURE, { FAKE_VERSION: "29.2.0" });
    expect(s.networks()).toEqual({ "shop-public": ["true", PROJECT] });
  });

  it("replaces a network under its running containers", () => {
    const s = server({ routes: route(STATIC, "eth0") });
    s.put("net/shop-public", "false\n");
    s.put("on-shop-public", "c1\nc2\n");
    s.run(ENSURE);
    expect(s.networks()).toEqual({ "shop-public": ["true", PROJECT] });
    expect(s.attached("shop-public")).toEqual(["c1", "c2"]);
    s.run(`${ENSURE} no`);
    expect(s.networks()).toEqual({ "shop-public": ["false", PROJECT] });
    expect(s.attached("shop-public")).toEqual(["c1", "c2"]);
  });

  it("keeps a network it can't remove, with its containers", () => {
    const s = server({ routes: route(STATIC, "eth0") });
    s.put("net/shop-public", "true\n");
    s.put("on-shop-public", "c1\n");
    s.put("in-use", "");
    expect(s.run(`${ENSURE} no`)).toContain("could not be replaced");
    expect(s.networks()).toEqual({ "shop-public": ["true"] });
    expect(s.attached("shop-public")).toEqual(["c1"]);
  });
});

describe("public_network_check", () => {
  const started = (routes: string | undefined) => {
    const s = server({ routes: route(STATIC, "eth0") });
    s.run(ENSURE);
    s.put("on-shop-public", "c1\n");
    if (routes !== undefined) s.put("routes-c1", routes);
    return s;
  };

  it("keeps a network its containers reach the internet through, and one it can't check", () => {
    for (const routes of [route(STATIC, "eth1") + LOOPBACK, undefined]) {
      const s = started(routes);
      expect(s.run(CHECK)).toBe("");
      expect(s.networks()["shop-public"]?.[0]).toBe("true");
    }
  });

  it("goes on without IPv6, and says so, when Docker sends the ports through another network", () => {
    const s = started(LOOPBACK);
    expect(s.run(CHECK)).toMatch(/^::notice::Docker does not publish these ports/);
    expect(s.networks()).toEqual({
      "shop-public": ["false", PROJECT, "dev.opscrew.ipv6-off=29.1.0"],
    });
    expect(s.attached("shop-public")).toEqual(["c1"]);
    expect(s.run(ENSURE)).toBe("");
    expect(s.networks()["shop-public"]?.[0]).toBe("false");
  });

  it("attaches a container that publishes ports and is on no network after a cut, or says so", () => {
    const s = server({ routes: route(STATIC, "eth0") });
    s.run(ENSURE);
    s.put("project", "c1\n");
    expect(s.run(CHECK)).toBe("");
    expect(s.attached("shop-public")).toEqual(["c1"]);
    s.run(CHECK);
    expect(s.attached("shop-public")).toEqual(["c1"]);
    rmSync(join(s.path, "on-shop-public"));
    s.put("no-connect", "");
    expect(s.run(CHECK)).toMatch(/^::notice::A container of shop that publishes ports is not on/);
  });
});

describe("public_network_ports", () => {
  const PORTS = "public_network_ports shop-public";
  const socket = (address: string, port: number, state: string) =>
    `   0: ${address}:${port.toString(16).toUpperCase().padStart(4, "0")} ${ZERO}:0000 ${state} 00000000:00000000\n`;
  const MAPPED = "0000000000000000FFFF000000000000";
  const LOCAL = "00000000000000000000000001000000";
  const listening = (tcp: string | undefined, udp = "") => {
    const s = server({ routes: route(STATIC, "eth0") });
    s.run(ENSURE);
    s.put("on-shop-public", "c1\n");
    s.put("ports-c1", "25/tcp 19132/udp \n");
    if (tcp !== undefined) s.put("tcp6-c1", `  sl  local_address\n${tcp}`);
    s.put("udp6-c1", `  sl  local_address\n${udp}`);
    return s;
  };

  it("says nothing when the app listens over IPv6 on each, or the network has none", () => {
    const s = listening(socket(ZERO, 25, "0A"), socket(ZERO, 19132, "07"));
    expect(s.run(PORTS)).toBe("");
    const none = listening("");
    none.run(`${ENSURE} no`);
    expect(none.run(PORTS)).toBe("");
  });

  it("names each port nothing listens on over IPv6", () => {
    for (const tcp of [
      "",
      socket(ZERO, 26, "0A"),
      socket(ZERO, 25, "01"),
      socket(MAPPED, 25, "0A"),
      socket(LOCAL, 25, "0A"),
    ]) {
      const said = listening(tcp).run(PORTS);
      expect(said).toContain("Nothing listens over IPv6 on the port 25/tcp in shop-c1-1,");
      expect(said).toContain("Nothing listens over IPv6 on the port 19132/udp in shop-c1-1,");
    }
  });

  it("says when it can't look", () => {
    expect(listening(undefined).run(PORTS)).toMatch(/^::notice::OpsCrew could not check in the c/);
  });
});
