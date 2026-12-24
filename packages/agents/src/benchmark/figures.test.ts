/** Every tool's output, as it was printed on a real server, gives the figures of its test (FR-10609). */
import type { BenchmarkTest } from "@opscrew/connector-ssh-host";
import { serviceSpec } from "@opscrew/iac-templates";
import { SelfHostedServiceKindSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordedOutputs, testPlan } from "../testing";
import { containersOf, factsOf } from "./__fixtures__/facts";
import { figuresOf } from "./figures";
import { serviceTestOf } from "./services";
import { chooseTests } from "./tests";

const { plan } = chooseTests({
  facts: factsOf({ containers: containersOf("shop"), apps: ["shop"] }),
  server: "app",
  environment: "prod",
  plan: testPlan(),
  jobs: ["game", "sqlite"],
  internet: true,
});
const game: BenchmarkTest = {
  kind: "game",
  id: "game",
  app: "arena",
  protocol: "a2s",
  port: 27015,
  busy: true,
  runSeconds: 5,
  repeat: 3,
  seconds: 36,
  memoryMb: 96,
  writesMb: 0,
};
const services = SelfHostedServiceKindSchema.options.map((kind) =>
  serviceTestOf(`service-${kind}`, {
    kind,
    name: kind,
    memoryMb: serviceSpec(kind).memory.defaultMb,
  }),
);
const tests: BenchmarkTest[] = [
  ...plan.tests.filter((test) => test.kind !== "service"),
  game,
  ...services,
];

describe("the recorded output of", () => {
  it.each(tests.map((test) => [test.id, test] as const))("%s", (_id, test) => {
    const { read, figures } = figuresOf(test);
    const outputs = recordedOutputs(test);
    expect(Object.keys(outputs).sort()).toEqual(Object.keys(read).sort());
    const readings = Object.entries(outputs).flatMap(
      ([step, output]) => read[step]?.(output) ?? [],
    );
    // Each figure once, none without a name, and each a number.
    expect(readings.map(({ figure }) => figure).sort()).toEqual(Object.keys(figures).sort());
    for (const { figure, value } of readings) {
      expect(Number.isFinite(value) && value >= 0, `${figure} ${value}`).toBe(true);
    }
  });

  it("reads the numbers themselves", () => {
    const values = (kind: BenchmarkTest["kind"]) => {
      const test = tests.find((one) => one.kind === kind) as BenchmarkTest;
      return Object.fromEntries(
        Object.entries(recordedOutputs(test)).flatMap(([step, output]) =>
          (figuresOf(test).read[step]?.(output) ?? []).map(({ figure, value }) => [figure, value]),
        ),
      );
    };
    expect(values("internet")).toEqual({ download: 941.2, upload: 612.7, delay: 4.1, resent: 0.2 });
    expect(values("cpu").rate).toBeGreaterThan(100);
  });
});

describe("output that can't be read", () => {
  it.each(tests.map((test) => [test.id, test] as const))("%s says so", (_id, test) => {
    for (const read of Object.values(figuresOf(test).read)) {
      expect(() => read("Segmentation fault")).toThrow(/printed no |OpsCrew can't read/);
    }
  });
});
