/** How a cloud starts a container of the app's image for a worker or a job (feature 110). */
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testPlan } from "../__fixtures__/plans";
import { withBuild } from "../workflow/__fixtures__/plans";
import { imageStart, jobStart } from "./index";

const node = withBuild(testPlan(), "generated-dockerfile", { language: "node", version: "24" });
const withProbe = (probe: string) =>
  ({ ...node, app: { ...node.app, build: { ...node.app.build, probe } } }) as DeployPlan;
const route = { name: "tick", schedule: "@hourly", route: "/tick?a='b'", enabled: true };

describe("the start of a worker or a job where no Docker Compose runs it", () => {
  it("is the command's words, or a shell's with the text as it is", () => {
    expect(imageStart(node, "node m.js --all", { exec: true })).toEqual(["node", "m.js", "--all"]);
    // Compose would read `$` itself; a cloud doesn't.
    expect(imageStart(node, "node m.js $HOME", { exec: true })).toEqual([
      "sh",
      "-c",
      "exec node m.js $HOME",
    ]);
    const job = { name: "report", schedule: "@daily", command: "node r.js", enabled: true };
    expect(jobStart(node, job)).toEqual(["node", "r.js"]);
  });

  it.each(["node", "bun", "deno", "python", "ruby", "php"])(
    "calls a route at the app's own address with %s, and has no secret in it",
    (probe) => {
      const text = jobStart(withProbe(probe), route).join(" ");
      expect(text).toContain("OPSCREW_APP_URL");
      expect(text).toContain("CRON_SECRET");
      expect(text).toContain("/tick?a=");
      expect(text).not.toContain("http://app:");
    },
  );

  it.each(["bash", "wget", "none"])("refuses a route for an image with only %s", (probe) => {
    expect(() => jobStart(withProbe(probe), route)).toThrow(
      /cron job tick calls the app's route .*no tool OpsCrew can call an HTTPS address with/,
    );
  });
});
