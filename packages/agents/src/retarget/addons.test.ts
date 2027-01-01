/** `opscrew retarget` off a server with self-hosted Gitea or Headscale on it (#791). */
import { findExecutable } from "@opscrew/core";
import { type DeployPlan, GiteaSchema, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { moveHarness } from "../testing";
import { caught, run } from "./__fixtures__/assert";
import { requireNoAddonsLeft } from "./addons";

const GITEA = GiteaSchema.parse({
  enabled: true,
  version: "27.1.0",
  hostname: "git.example.com",
  adminEmail: "admin@example.com",
});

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
    expect(error.hint).toMatch(
      /^First copy what you need from self-hosted Gitea\. Then turn it off: /,
    );
    expect(error.hint).toContain("you can turn it on again on the new server");
    expect(h.events.slice(mark)).toEqual([]);
    expect(h.handler.requests).toEqual([]);
    expect((await readArtifact("plan", h.paths.files.plan)).retarget).toBeUndefined();
  });
});

describe("requireNoAddonsLeft", () => {
  const plan = (fields: object) => ({ target: { provider: "own" }, ...fields }) as DeployPlan;
  const MOVE = { to: "hetzner", beside: false, flags: "", again: "opscrew retarget --to hetzner" };
  const stop = (from: DeployPlan, move: Partial<typeof MOVE> = {}) =>
    caught((async () => requireNoAddonsLeft(from, { ...MOVE, ...move }))());

  it("names both add-ons, and what stays on the user's own server", async () => {
    const headscale = {
      enabled: true,
      version: "0.29.8",
      hostname: "hs.example.com",
      baseDomain: "mesh.internal",
    };
    const error = await stop(plan({ gitea: GITEA, headscale }), { flags: " --env staging" });
    expect(error.message).toContain(
      "self-hosted Gitea and self-hosted Headscale, and OpsCrew can't move them to another server: nothing could turn them off on the old one afterwards.",
    );
    expect(error.hint).toContain("`opscrew addon disable headscale --env staging`");
    expect(error.hint).toContain("Without `--delete-data` that keeps");
    expect(error.hint).toContain("Then run `opscrew retarget --to hetzner` again.");
  });

  it.each([{ to: "portainer" }, { to: "own", beside: true }])(
    "promises no add-on where none can run: $to",
    async (move) => {
      expect((await stop(plan({ gitea: GITEA }), move)).hint).not.toContain("on again");
    },
  );

  it("lets a server without them, or with them turned off, move", () => {
    requireNoAddonsLeft(plan({}), MOVE);
    requireNoAddonsLeft(plan({ gitea: { ...GITEA, enabled: false } }), MOVE);
  });
});
