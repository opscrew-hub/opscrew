import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { AGENT_VARIABLES, readAgentEnv } from "./env";

const token = fakeSecret("generic-password", "agent-token");
const urlSecret = fakeSecret("github-token", "url");

function goodEnv(): Record<string, string | undefined> {
  return {
    OPSCREW_AGENT_URL: "wss://example.com/agent",
    OPSCREW_AGENT_TOKEN: token,
    OPSCREW_APP: "shop",
    OPSCREW_ENVIRONMENT: "prod",
    OPSCREW_VERSION: "0.2.13",
    OPSCREW_PROJECT: "shop",
    OPSCREW_SERVICES: "app,worker,cron",
    DOCKER_HOST: "unix:///run/opscrew-docker-ro/docker.sock",
    PATH: "/usr/bin",
  };
}

/** The leak check: no message repeats a value of the environment. */
function expectNoValue(message: string, env: Record<string, string | undefined>): void {
  for (const value of Object.values(env)) {
    if (value !== undefined && value.length >= 4) expect(message).not.toContain(value);
  }
  for (const secret of [token, urlSecret]) expect(message).not.toContain(secret);
}

describe("readAgentEnv", () => {
  it("reads the agent's settings", () => {
    expect(readAgentEnv(goodEnv())).toEqual({
      ok: true,
      config: {
        url: "wss://example.com/agent",
        token,
        app: "shop",
        environment: "prod",
        opscrew: "0.2.13",
        project: "shop",
        services: ["app", "worker", "cron"],
        dockerSocket: "/run/opscrew-docker-ro/docker.sock",
      },
    });
  });

  it("reads the game's service, and refuses what is no name", () => {
    expect(readAgentEnv({ ...goodEnv(), OPSCREW_GAME_SERVICE: "app" })).toMatchObject({
      config: { game: "app" },
    });
    for (const value of ["", "app,worker"]) {
      expect(readAgentEnv({ ...goodEnv(), OPSCREW_GAME_SERVICE: value })).toMatchObject({
        ok: false,
        message: expect.stringContaining("OPSCREW_GAME_SERVICE"),
      });
    }
  });

  it.each(AGENT_VARIABLES)("refuses a missing or empty %s, naming it", (name) => {
    for (const value of [undefined, ""]) {
      const env = { ...goodEnv(), [name]: value };
      const result = readAgentEnv(env);
      expect(result.ok).toBe(false);
      const message = result.ok ? "" : result.message;
      expect(message).toContain(name);
      expect(message).toMatch(/^OpsCrew's agent can't start: /);
      expect(message).toContain("not set");
      expectNoValue(message, env);
    }
  });

  const malformed: [string, string][] = [
    ["OPSCREW_AGENT_URL", "https://example.com/agent"],
    ["OPSCREW_AGENT_URL", `wss://agent:${urlSecret}@example.com/agent`],
    ["OPSCREW_AGENT_URL", `wss://${urlSecret}@example.com/agent`],
    ["OPSCREW_AGENT_URL", `not a url ${urlSecret}`],
    ["OPSCREW_AGENT_TOKEN", `${token} ${token}`],
    ["OPSCREW_AGENT_TOKEN", `${token}\n`],
    ["OPSCREW_APP", "   "],
    ["OPSCREW_PROJECT", "Shop Admin"],
    ["OPSCREW_PROJECT", "-shop"],
    ["OPSCREW_SERVICES", "app,,worker"],
    ["OPSCREW_SERVICES", "app, worker"],
    ["OPSCREW_SERVICES", "app/../x"],
    ["DOCKER_HOST", "tcp://203.0.113.10:2375"],
    ["DOCKER_HOST", "/run/opscrew-docker-ro/docker.sock"],
  ];

  it.each(malformed)("refuses a malformed %s without its value", (name, value) => {
    const env = { ...goodEnv(), [name]: value };
    const result = readAgentEnv(env);
    expect(result.ok).toBe(false);
    const message = result.ok ? "" : result.message;
    expect(message).toContain(name);
    expect(message).not.toContain("not set");
    expectNoValue(message, env);
  });

  it("reads the services that scale, which an app without scaling doesn't have", () => {
    const result = readAgentEnv({ ...goodEnv(), OPSCREW_SCALED_SERVICES: "app,worker" });
    expect(result.ok && result.config.scaled).toEqual(["app", "worker"]);
    for (const value of ["", "../env/app.env", "app,,worker"]) {
      const bad = readAgentEnv({ ...goodEnv(), OPSCREW_SCALED_SERVICES: value });
      expect(bad.ok ? "" : bad.message).toMatch(/can't start: OPSCREW_SCALED_SERVICES must list/);
      if (value !== "") expect(bad.ok ? "" : bad.message).not.toContain(value);
    }
  });

  it("names the first wrong variable when several are", () => {
    const env = { ...goodEnv(), OPSCREW_AGENT_TOKEN: undefined, DOCKER_HOST: "tcp://x" };
    const result = readAgentEnv(env);
    expect(result.ok ? "" : result.message).toContain("OPSCREW_AGENT_TOKEN");
    expect(result.ok ? "" : result.message).not.toContain("DOCKER_HOST");
  });
});
