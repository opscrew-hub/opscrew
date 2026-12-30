import type { SwarmServiceState } from "@opscrew/connector-ssh-host";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps } from "../testing";
import { warnOfDownSwarmAddons } from "./swarm-wait";

const COMPOSE = "services:\n  app:\n    image: a:1\n  writer:\n    image: b:1\n";

/** `service` of the stack with one task in `state`, on its present settings or earlier ones. */
const service = (stack: string, name: string, state = "running", current = true) =>
  ({
    name: `${stack}_${name}`,
    replicas: 1,
    tasks: [
      {
        id: `${name}-1`,
        state,
        current,
        ...(state === "running" ? {} : { error: "no such image" }),
      },
    ],
  }) as SwarmServiceState;

async function wait(looks: (stack: string, look: number) => SwarmServiceState[] | undefined) {
  const deps = await createTestPhaseDeps({});
  const seen = new Map<string, number>();
  let slept = 0;
  await warnOfDownSwarmAddons(
    deps,
    ["opscrew-gitea", "opscrew-headscale"].map((stack) => ({ stack, compose: COMPOSE })),
    {
      state: async (stack) => {
        const look = (seen.get(stack) ?? 0) + 1;
        seen.set(stack, look);
        return looks(stack, look);
      },
      sleep: async (ms) => {
        slept += ms;
      },
      where: (stack) => `Look at ${stack}.`,
    },
  );
  const warned = deps.reporter.lines.flatMap(({ level, message }) =>
    level === "warn" ? [message] : [],
  );
  return { warned, minutes: slept / 2 / 60_000 };
}

describe("waiting for the add-ons' stacks on a Swarm (113, FR-11318)", () => {
  it("says nothing once every service runs, also after Headscale's first restarts", async () => {
    const { warned, minutes } = await wait((stack, look) => [
      service(stack, "app"),
      service(stack, "writer", stack === "opscrew-headscale" && look < 8 ? "failed" : "running"),
    ]);
    expect(warned).toEqual([]);
    expect(minutes).toBeLessThan(2);
  });

  it("warns of the service that doesn't start, and where to look", async () => {
    const { warned } = await wait((stack) => [
      service(stack, "app"),
      service(stack, "writer", stack === "opscrew-gitea" ? "rejected" : "running"),
    ]);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("opscrew-gitea doesn't run whole. writer: ");
    expect(warned[0]).toContain("no such image");
    expect(warned[0]).toContain("Look at opscrew-gitea.");
  });

  it("counts neither a service of earlier settings nor a stack that isn't there", async () => {
    const { warned, minutes } = await wait((stack) =>
      stack === "opscrew-gitea"
        ? [service(stack, "app"), service(stack, "writer", "running", false)]
        : [],
    );
    expect(warned).toHaveLength(2);
    expect(minutes).toBeGreaterThanOrEqual(3);
    expect(minutes).toBeLessThan(4);
  });

  it("gives up on a stack that can't be read, and goes on", async () => {
    const { warned } = await wait(() => undefined);
    expect(warned).toHaveLength(2);
    expect(warned[0]).toContain("couldn't read the stack's state");
  });
});
