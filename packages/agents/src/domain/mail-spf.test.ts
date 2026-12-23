import { describe, expect, it } from "vitest";
import { type SpfAnswer, type SpfServer, spfAnswer, spfWithServer } from "./mail-spf";

const SERVER: SpfServer = {
  hostname: "mail.example.com",
  domain: "example.com",
  address: { ipv4: "203.0.113.10" },
};
const BOTH: SpfServer = {
  ...SERVER,
  address: { ipv4: "203.0.113.10", ipv6: "2001:db8::10" },
};
const UNKNOWN: SpfServer = { hostname: SERVER.hostname, domain: SERVER.domain };

describe("what an SPF record says of the mail server", () => {
  it.each<[string, SpfServer, boolean, SpfAnswer]>([
    ["v=spf1 mx -all", SERVER, true, "yes"],
    ["v=spf1 mx -all", SERVER, false, "no"],
    ["v=spf1 mx:example.com/28 -all", SERVER, true, "yes"],
    ["v=spf1 mx:example.net -all", SERVER, true, "unknown"],
    ["v=spf1 ip4:203.0.113.10 -all", SERVER, false, "yes"],
    ["v=spf1 ip4:203.0.113.0/24 ~all", SERVER, false, "yes"],
    ["v=spf1 ip4:198.51.100.7 -all", SERVER, false, "no"],
    ["v=spf1 ip4:nonsense -all", SERVER, false, "no"],
    ["v=spf1 a:mail.example.com -all", SERVER, false, "yes"],
    ["v=spf1 a:www.example.com -all", SERVER, false, "unknown"],
    ["v=spf1 a -all", SERVER, false, "unknown"],
    ["v=spf1 include:spf.example.net ~all", SERVER, false, "unknown"],
    ["v=spf1 redirect=spf.example.net", SERVER, false, "unknown"],
    ["v=spf1 -ip4:203.0.113.10 +all", SERVER, false, "no"],
    ["v=spf1 -all", SERVER, false, "no"],
    // Both addresses send.
    ["v=spf1 ip4:203.0.113.10 -all", BOTH, false, "no"],
    ["v=spf1 ip4:203.0.113.10 ip6:2001:DB8:0::/48 -all", BOTH, false, "yes"],
    ["v=spf1 ip4:203.0.113.10 -all", UNKNOWN, false, "unknown"],
    ["v=spf1 mx -all", UNKNOWN, true, "yes"],
  ])("%s", (text, server, mx, answer) => {
    expect(spfAnswer(text, server, mx)).toBe(answer);
  });

  it.each<[string, SpfServer, string[], string]>([
    [
      "v=spf1 include:example.net ~all",
      BOTH,
      [],
      "v=spf1 ip4:203.0.113.10 ip6:2001:db8::10 include:example.net ~all",
    ],
    ["v=spf1 ip4:203.0.113.0/24 -all", SERVER, [], "v=spf1 ip4:203.0.113.0/24 -all"],
    ["v=spf1 ip4:203.0.113.0/24 -all", BOTH, [], "v=spf1 ip6:2001:db8::10 ip4:203.0.113.0/24 -all"],
    ["V=SPF1 a  mx ~all", SERVER, [], "V=SPF1 a  mx ~all"],
    ["v=spf1 -all", UNKNOWN, [], "v=spf1 a:mail.example.com -all"],
    // The server's address changed: only the part OpsCrew added goes.
    [
      "v=spf1 ip4:198.51.100.7 ip4:198.51.100.8 include:example.net ~all",
      SERVER,
      ["ip4:198.51.100.7"],
      "v=spf1 ip4:203.0.113.10 ip4:198.51.100.8 include:example.net ~all",
    ],
    ["v=spf1 ip4:203.0.113.10 -all", SERVER, ["ip4:203.0.113.10"], "v=spf1 ip4:203.0.113.10 -all"],
  ])("adds what is missing to %s", (text, server, own, expected) => {
    expect(spfWithServer(text, server, own)).toBe(expected);
    expect(spfWithServer(expected, server, own)).toBe(expected);
  });
});
