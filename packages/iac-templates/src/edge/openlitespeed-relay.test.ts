import { CLIENT_ADDRESS_HEADERS, SITE_HEADERS } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { EDGE_HOST_SUBNET } from "./host-network";
import { RELAY_CONF, RELAY_CONTEXT, relayAddress, relayPath } from "./openlitespeed-relay";

/** What the relay reads from a request line's path: the patterns as its configuration has them. */
function read(path: string): string[] | undefined {
  const segments = /if \(\$request_uri ~ "(.+)"\) \{/.exec(RELAY_CONF)?.[1] ?? "";
  const rest = /\t"~(.+)" \$opscrew_rest;/.exec(RELAY_CONF)?.[1] ?? "";
  const read = new RegExp(segments).exec(path)?.slice(1);
  const after = new RegExp(rest).exec(path)?.groups?.opscrew_rest;
  return read && after !== undefined ? [...read, after] : undefined;
}

describe("OpenLiteSpeed's relay", () => {
  it("reads what OpenLiteSpeed wrote before the request's own path, which goes on as it came", () => {
    const before = relayPath({
      scheme: "https",
      keep: "CF-Connecting-IP",
      upstream: "shop-kamal-proxy:80",
      client: "2001:db8::7",
    });
    const asked = "/a%2Fb/../c%3F?x=/http/-/other:80/1.2.3.4/";
    for (const path of [`${before}${asked}`, `${RELAY_CONTEXT}${before}${asked}`]) {
      expect(read(path)).toEqual([
        "https",
        "CF-Connecting-IP",
        "shop-kamal-proxy:80",
        "2001:db8::7",
        asked,
      ]);
    }
    expect(relayPath({ scheme: "http", upstream: "app:80", client: "%{REMOTE_ADDR}" })).toBe(
      "/http/-/app:80/%{REMOTE_ADDR}",
    );
  });

  it("sends on what follows as it came: a `set` capture would be percent-encoded again", () => {
    expect(RELAY_CONF).toContain("\tmap $request_uri $opscrew_asked {\n");
    expect(RELAY_CONF).not.toContain("set $opscrew_asked");
  });

  it("answers nothing else", () => {
    for (const path of ["/", "/up", "/ftp/-/app:80/1.2.3.4/", "/https/-/app:80/1.2.3.4"]) {
      expect(read(path)).toBeUndefined();
    }
    expect(RELAY_CONF).toContain("\t\tif ($opscrew_allowed = 0) {\n\t\t\treturn 404;\n\t\t}\n");
  });

  it("sends a request to another container by its name, and to the host only from the network to it", () => {
    const [, map = ""] = /\$opscrew_allowed \{\n([^}]*)\}/.exec(RELAY_CONF) ?? [];
    const patterns = [...map.matchAll(/"~(.+)" 1;/g)].map(([, one = ""]) => new RegExp(one));
    expect(patterns).toHaveLength(2);
    const from = (networks: string, upstream: string) =>
      patterns.some((one) => one.test(`${networks}:${upstream}`));
    const sends = (front: 0 | 1, upstream: string) => {
      // Nothing for a caller on one network at the relay's address on the other.
      expect([from("01", upstream), from("10", upstream)], upstream).toEqual([false, false]);
      return from(`${front}${front}`, upstream);
    };
    for (const name of [
      "shop-kamal-proxy:80",
      "2048-kamal-proxy:80",
      "opscrew-gitea:3000",
      "app:80",
    ]) {
      expect([sends(0, name), sends(1, name)], name).toEqual([true, true]);
    }
    expect([sends(0, "172.30.254.1:8080"), sends(1, "172.30.254.1:8080")]).toEqual([false, true]);
    for (const other of [
      ...["", "172.30.254.2:80", "172.30.254.1", "172.30.254.1.:80", "172.030.254.001:80"],
      ...["2887712257:80", "0xac1efe01:80", "[::ffff:172.30.254.1]:80", "[::ffff:ac1e:fe01]:80"],
      ...["host.docker.internal:80", "page.example.com:80", "a@172.30.254.1:80", "172%2E30:80"],
    ]) {
      expect([sends(0, other), sends(1, other)], other).toEqual([false, false]);
    }
    expect(RELAY_CONF).toContain(
      `\tgeo $opscrew_from_front {\n\t\tdefault 0;\n\t\t${EDGE_HOST_SUBNET} 1;\n\t}\n`,
    );
    expect(RELAY_CONF).toContain(
      `\tgeo $server_addr $opscrew_at_front {\n\t\tdefault 0;\n\t\t${EDGE_HOST_SUBNET} 1;\n\t}\n`,
    );
    // From the address it was called at, for every other caller.
    expect(RELAY_CONF).toContain(
      '\tmap $opscrew_from_front $opscrew_source {\n\t\t1 "";\n\t\tdefault $server_addr;\n\t}\n',
    );
    expect(RELAY_CONF).toContain("\t\tproxy_bind $opscrew_source;\n");
    expect(relayAddress("shop-kamal-proxy:80")).toBe("openlitespeed-relay:8080");
    expect(relayAddress("172.30.254.1:8080")).toBe("openlitespeed-relay.opscrew-edge-host:8080");
  });

  it("answers one request per connection, and becomes a tunnel only for a WebSocket", () => {
    expect(RELAY_CONF).toContain("\t\tkeepalive_timeout 0;\n");
    expect(RELAY_CONF).toContain("\t\tproxy_set_header Upgrade $opscrew_upgrade;\n");
    expect(RELAY_CONF).toContain(
      '\tmap $http_upgrade $opscrew_upgrade {\n\t\twebsocket websocket;\n\t\tdefault "";\n\t}\n',
    );
    expect(RELAY_CONF).toContain(
      "\tmap $opscrew_upgrade $opscrew_connection {\n\t\twebsocket upgrade;\n\t\tdefault close;\n\t}\n",
    );
  });

  it("keeps small buffers for an open WebSocket, and room for an ordinary answer's long headers", () => {
    const location = (path: string, size: string) =>
      `\t\tlocation ${path} {\n\t\t\tproxy_buffer_size ${size};\n\t\t\tproxy_pass http://$opscrew_upstream$opscrew_asked;\n\t\t}\n`;
    expect(RELAY_CONF).toContain(location("/", "8k"));
    expect(RELAY_CONF).toContain(location("/.opscrew-relay/", "16k"));
  });

  it("sends the client's address OpenLiteSpeed wrote, and no other header that names one", () => {
    expect(RELAY_CONF).toContain(
      "\tmap $opscrew_kept $opscrew_kept_x_forwarded_for {\n\t\tX-Forwarded-For $http_x_forwarded_for;\n\t\tdefault $opscrew_client;\n\t}\n",
    );
    expect(RELAY_CONF).toContain(
      "\t\tproxy_set_header X-Forwarded-For $opscrew_kept_x_forwarded_for;\n",
    );
    expect(RELAY_CONF).toContain("\t\tproxy_set_header X-Forwarded-Proto $opscrew_scheme;\n");
    expect(RELAY_CONF).toContain("\t\tproxy_set_header X-Forwarded-Host $http_host;\n");
    // The provider's own stays where the site names it, and only there.
    const kept = ["CF-Connecting-IP", "Fastly-Client-IP", "X-Real-IP"];
    for (const name of kept) {
      const variable = `$opscrew_kept_${name.toLowerCase().replaceAll("-", "_")}`;
      expect(RELAY_CONF).toContain(
        `\tmap $opscrew_kept ${variable} {\n\t\t${name} $http_${name.toLowerCase().replaceAll("-", "_")};\n\t\tdefault "";\n\t}\n`,
      );
      expect(RELAY_CONF).toContain(`\t\tproxy_set_header ${name} ${variable};\n`);
    }
    for (const name of [...CLIENT_ADDRESS_HEADERS, ...SITE_HEADERS]) {
      if (!kept.includes(name)) {
        expect(RELAY_CONF).toContain(`\t\tproxy_set_header ${name} "";\n`);
      }
    }
  });

  it("never sends an edge's origin token to the app", () => {
    expect(RELAY_CONF).toContain('\t\tproxy_set_header X-OpsCrew-Origin-Token "";\n');
  });
});
