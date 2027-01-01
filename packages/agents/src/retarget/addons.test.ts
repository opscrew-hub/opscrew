/** `opscrew retarget` off a server with self-hosted Gitea or Headscale on it (#791). */
import { findExecutable } from "@opscrew/core";
import { type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { moveHarness } from "../testing";
import { caught, run } from "./__fixtures__/assert";
import { requireNoAddonsLeft } from "./addons";

const GITEA: DeployPlan["gitea"] = {
  enabled: true,
  version: "27.1.0",
  hostname: "git.example.com",
  adminEmail: "admin@example.com",
};

describe.skipIf(!findExecutable("git"))("retarget with self-hosted Gitea", () => {
  it("stops before any change, and says that its data goes with the old server", async () => {
    const h = await moveHarness({ fields: { gitea: GITEA } });
    const mark = h.events.length;
    const error = await caught(run(h));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toBe(
      "The server has self-hosted Gitea, and OpsCrew can't move it to another server: finishing the move deletes the old one with its repositories and database. Nothing was changed.",
    );
    expect(error.hint).toContain("`opscrew addon disable gitea`");
    expect(error.hint).toContain("copy what you need from it first");
    expect(h.events.slice(mark)).toEqual([]);
    expect(h.handler.requests).toEqual([]);
    expect((await readArtifact("plan", h.paths.files.plan)).retarget).toBeUndefined();
  });
});

describe("requireNoAddonsLeft", () => {
  const plan = (fields: object) => ({ target: { provider: "own" }, ...fields }) as DeployPlan;

  it("names both add-ons, and what stays on the user's own server", async () => {
    const both = plan({
      gitea: GITEA,
      headscale: {
        enabled: true,
        version: "0.29.8",
        hostname: "hs.example.com",
        baseDomain: "mesh.internal",
      },
    });
    const error = await caught(
      (async () => requireNoAddonsLeft(both, " --env staging", "opscrew retarget --to hetzner"))(),
    );
    expect(error.message).toContain(
      "self-hosted Gitea and self-hosted Headscale, and OpsCrew can't move them to another server: nothing could turn them off on the old one afterwards.",
    );
    expect(error.hint).toContain("`opscrew addon disable headscale --env staging`");
    expect(error.hint).toContain("Without `--delete-data` that keeps");
    expect(error.hint).toContain("Then run `opscrew retarget --to hetzner` again.");
  });

  it("lets a server without them, or with them turned off, move", () => {
    requireNoAddonsLeft(plan({}), "", "opscrew retarget");
    requireNoAddonsLeft(plan({ gitea: { ...GITEA, enabled: false } }), "", "opscrew retarget");
  });
});
