// Feature 018 (T1811): a healthy deploy that verify records also records where each service runs.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { FetchLike, RemoteExec } from "@opscrew/contracts";
import { findExecutable, NodeCommandRunner } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { nativeRemoteServices } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { requireNoNativeMove, withRanPlacement } from "../design/moves";
import { DATA_IPV4, nativeServersPlan } from "../provision/__fixtures__/native-servers";
import { updateServerAddresses } from "../shared/server-record";
import { APP_HOST, splitWorld } from "../status/__fixtures__/split";
import { createProject, createTestPhaseDeps } from "../testing";
import { runVerify } from "./run";

/** The app's site on its server's address: healthy, with OpsCrew's security headers. */
const site: FetchLike = async (input) => {
  const url = String(input);
  if (url === `http://${APP_HOST}/` || url === `http://${APP_HOST}/api/health`) {
    return new Response("ok", {
      headers: {
        "x-content-type-options": "nosniff",
        "x-frame-options": "SAMEORIGIN",
        "referrer-policy": "strict-origin-when-cross-origin",
      },
    });
  }
  return new Response("not found", { status: 404 });
};

async function verified(fields: object = {}) {
  const w = await splitWorld();
  await writeArtifact(
    "plan",
    w.deps.paths.files.plan,
    DeployPlanSchema.parse({ ...w.plan, ...fields }),
  );
  const result = await runVerify(w.deps, {
    fetch: site,
    resolver: { resolve4: async () => [], resolve6: async () => [] },
    tcpConnect: async () => false,
    remote: w.remote,
    network: w.network,
  });
  expect(result.checks.filter((check) => check.status === "fail")).toEqual([]);
  return readArtifact("plan", w.deps.paths.files.plan);
}

describe("verify's record of a healthy deploy", () => {
  it("writes where each service runs when none is recorded", async () => {
    const plan = await verified();
    expect(plan.deployment.placement).toEqual({ db: "data" });
  });

  it("keeps a recorded placement, which only a move changes", async () => {
    const w = await splitWorld();
    // db runs on the app's server; plan.yaml was edited by hand to place it on data.
    const plan = await verified({ deployment: { ...w.plan.deployment, placement: { db: "app" } } });
    expect(plan.deployment.placement).toEqual({ db: "app" });
  });

  it("leaves the placement to the move while one is under way", async () => {
    const plan = await verified({
      move: { service: "db", from: "app", to: "data", step: "deployed", copy: "dump" },
    });
    expect(plan.deployment.placement).toBeUndefined();
  });
});

/** GitHub's API for acme/shop: one successful deploy run. */
const github: FetchLike = async (input) => {
  const url = new URL(String(input));
  if (url.host !== "api.github.com") throw new Error(`Unexpected request: ${url}`);
  if (url.pathname === "/repos/acme/shop") {
    return Response.json({ default_branch: "main", private: true });
  }
  return Response.json({
    workflow_runs: [
      {
        id: 77,
        status: "completed",
        conclusion: "success",
        html_url: "https://github.com/acme/shop/actions/runs/77",
        head_sha: "abc123",
        created_at: "2026-12-17T11:30:00Z",
      },
    ],
  });
};

/** Every server answers as a running game and healthy services do: db published on data. */
const healthy = (host: string): RemoteExec => ({
  host,
  run: async (command) => {
    const { address, port } = nativeRemoteServices(nativeServersPlan(NATIVE).plan)[0] ?? {};
    return command.startsWith("docker ps --filter")
      ? { exitCode: 0, stdout: `db|${address}:${port}->${port}/tcp\n`, stderr: "" }
      : { exitCode: 0, stdout: "running false 0 \n", stderr: "" };
  },
});

const NATIVE = { host: "hetzner", game: "armarserver" } as const;

describe.skipIf(!findExecutable("git"))(
  "verify's record of a native game deployed before 093 (093, D7)",
  () => {
    /**
     * A native game deployed on one host before 093 (no placement recorded) whose committed Compose
     * file has `db` on the game host, with plan.yaml edited by hand to put db on data.
     */
    async function edited(): Promise<{
      plan: DeployPlan;
      deps: Awaited<ReturnType<typeof createTestPhaseDeps>>;
    }> {
      const { plan } = nativeServersPlan(NATIVE);
      const old = DeployPlanSchema.parse({
        ...plan,
        deployment: {
          lastApplyAt: "2026-12-01T08:00:00.000Z",
          firstDeployAt: "2026-12-01T09:00:00.000Z",
        },
      });
      const project = await createProject(old);
      const compose = join(project.root, "opscrew", "runtime", "compose.yaml");
      await mkdir(dirname(compose), { recursive: true });
      await writeFile(compose, "services:\n  db:\n    image: postgres:17\n");
      await project.git(project.root, "add", "opscrew/runtime/compose.yaml");
      await project.git(project.root, "commit", "-m", "chore(opscrew): deployment files");
      const deps = await createTestPhaseDeps({
        root: project.root,
        runner: new NodeCommandRunner(),
        env: {
          OPSCREW_HOME: join(project.root, ".home-opscrew"),
          GITHUB_TOKEN: fakeSecret("github-token"),
        },
      });
      await mkdir(dirname(deps.paths.files.deployKey), { recursive: true });
      await writeFile(deps.paths.files.deployKey, "dummy-test-key\n");
      // data exists already (say, set up for something else), so every check can pass.
      await updateServerAddresses(deps.paths, (current) => ({
        ...current,
        servers: { data: { ipv4: DATA_IPV4 } },
      }));
      return { plan: old, deps };
    }

    it("records only where db ran, never the server edited by hand, and provision then refuses the move", async () => {
      const { deps } = await edited();
      const result = await runVerify(deps, {
        fetch: github,
        remote: healthy,
        resolver: { resolve4: async () => [], resolve6: async () => [] },
        tcpConnect: async () => false,
      });
      expect(result.checks.filter((check) => check.status === "fail")).toEqual([]);
      const saved = await readArtifact("plan", deps.paths.files.plan);
      expect(saved.deployment.placement).toEqual({ db: "app" });
      // What provision runs first, before any change.
      expect(() => requireNoNativeMove(saved, saved, "Nothing was changed.")).toThrow(
        /^db \(PostgreSQL\) runs on the app's server, and OpsCrew can't move/,
      );
    });

    it("records nothing when what ran can't be read", async () => {
      const { deps } = await edited();
      await deps.runner.run("git", ["rm", "-q", "--cached", "opscrew/runtime/compose.yaml"], {
        cwd: deps.paths.root,
      });
      await deps.runner.run("git", ["commit", "-q", "-m", "drop"], { cwd: deps.paths.root });
      await runVerify(deps, {
        fetch: github,
        remote: healthy,
        resolver: { resolve4: async () => [], resolve6: async () => [] },
        tcpConnect: async () => false,
      });
      const saved = await readArtifact("plan", deps.paths.files.plan);
      expect(saved.deployment.placement).toBeUndefined();
      // Unsure: provision counts db as running on the game host.
      const read = await withRanPlacement(deps, saved);
      expect(() => requireNoNativeMove(read, read, "Nothing was changed.")).toThrow(
        /^db \(PostgreSQL\) runs on the app's server/,
      );
    });
  },
);
