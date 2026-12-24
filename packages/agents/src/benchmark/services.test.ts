import { BenchmarkTestSchema } from "@opscrew/connector-ssh-host";
import { serviceSpec } from "@opscrew/iac-templates";
import { SelfHostedServiceKindSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { SERVICE_BENCHMARKS, serviceTestOf } from "./services";

const KINDS = SelfHostedServiceKindSchema.options;

describe("the table of services", () => {
  it("has a benchmark for every kind of service OpsCrew can run", () => {
    expect(Object.keys(SERVICE_BENCHMARKS).sort()).toEqual([...KINDS].sort());
  });

  it.each(KINDS)("%s: a server from the catalog, loads with readers, and words", (kind) => {
    const { memory } = serviceSpec(kind);
    const test = serviceTestOf(`service-${kind}`, { kind, name: kind, memoryMb: memory.defaultMb });
    expect(BenchmarkTestSchema.parse(test)).toEqual(test);
    expect(test.server.memoryMb).toBe(memory.defaultMb);
    expect(test.server.image).toMatch(/@sha256:[0-9a-f]{64}$/);
    // Every login it needs is a random one of the run's, and none is written into the plan.
    const names = new Set(test.secrets.map((secret) => secret.name));
    for (const [, name] of JSON.stringify(test.server).matchAll(/@@([a-z-]+)@@/g)) {
      expect(names).toContain(name);
    }
    expect(JSON.stringify([test.server.command, test.server.files])).not.toContain("@@");
    const entry = SERVICE_BENCHMARKS[kind];
    expect(Object.keys(entry.read).sort()).toEqual(
      test.steps.flatMap((step) => (step.measures ? [step.id] : [])).sort(),
    );
    // About two minutes for each, its start included.
    expect(test.seconds).toBeLessThanOrEqual(150);
  });

  it("measures the image that runs on the server, with the plan's memory", () => {
    const image = `postgres:17-alpine@sha256:${"a".repeat(64)}`;
    const test = serviceTestOf("service-db", {
      kind: "postgres",
      name: "db",
      memoryMb: 1024,
      image,
    });
    expect(test.server).toMatchObject({ image, memoryMb: 1024 });
    expect(test.memoryMb).toBe(1024);
  });

  it("leaves the app's own logins, pooler and extra servers out", () => {
    const test = serviceTestOf("service-db", {
      kind: "postgres",
      name: "db",
      memoryMb: 512,
      options: { logins: "separate", pooler: "pgbouncer", extensions: ["vector"] },
    });
    expect(test.secrets.map((secret) => secret.name)).toEqual(["password"]);
    expect(test.server.image).toMatch(/^pgvector\//);
  });
});
