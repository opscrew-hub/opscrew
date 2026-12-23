/**
 * The ports other packages read from here (feature 094's offset picker counts them as taken):
 * pinned, so a change to one fails here before a game is given a port an add-on or a private
 * network owns.
 */
import { describe, expect, it } from "vitest";
import { ALLOY_HTTP_PORT, BESZEL_AGENT_PORT } from "./constants";
import { networkPort } from "./network";
import { publishesHostPort } from "./parse";

describe("the ports of OpsCrew's add-ons and private networks", () => {
  it("pins Beszel's agent, Alloy and the first WireGuard interface", () => {
    expect(BESZEL_AGENT_PORT).toBe(45876);
    expect(ALLOY_HTTP_PORT).toBe(12345);
    // `WIREGUARD_FIRST_PORT` in @opscrew/plan-schema is pinned to the same value in the agents'
    // game-ports test: this package doesn't depend on plan-schema.
    expect(networkPort("wg-opscrew0")).toBe(51820);
  });

  it("reads a Docker publication's host ports by protocol", () => {
    const ports =
      "0.0.0.0:25565->25565/tcp, [::]:25565->25565/tcp, 127.0.0.1:9987-9989->9987-9989/udp";
    expect(publishesHostPort(ports, 25565, "tcp")).toBe(true);
    expect(publishesHostPort(ports, 25565, "udp")).toBe(false);
    expect(publishesHostPort(ports, 9989, "udp")).toBe(true);
    expect(publishesHostPort(ports, 9990, "udp")).toBe(false);
    expect(publishesHostPort("3000/tcp", 3000, "tcp")).toBe(false);
  });
});
