import { describe, expect, it } from "vitest";
import { planApp } from "./managed-environment";

describe("planApp", () => {
  const long = "a-very-long-application-name-of-41-letters";

  it("names the first app after itself and a further one after its key", () => {
    expect(planApp({ environment: "prod" }, "shop", undefined)).toEqual({ name: "shop" });
    expect(planApp({ app: "worker", environment: "staging" }, "shop", undefined)).toEqual({
      name: "worker-staging",
      key: "worker",
    });
  });

  it("cuts a long name, never the environment's", () => {
    const { name } = planApp({ environment: "staging" }, long, undefined);
    expect(name).toHaveLength(41);
    expect(name).toMatch(/^a-very-long-.*-staging$/);
  });
});
