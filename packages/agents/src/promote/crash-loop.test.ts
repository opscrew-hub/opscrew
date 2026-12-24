import type { ApprovalRequest } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { environmentPaths } from "../environments";
import { recordServerAddress } from "../shared";
import {
  CRASH_REASON,
  CrashLoopServer,
  withCrashLoop,
} from "../shared/__fixtures__/crash-loop-server";
import { SERVER_IPV4 } from "../testing";
import {
  commitOf,
  DEPLOY_RUN_URL,
  digestOf,
  PREVIOUS_IMAGE,
  type PromoteWorldOptions,
  promoteWorld,
  recordedPromotion,
  STAGING_IMAGE,
} from "./__fixtures__/world";
import { type PromoteOptions, promote } from "./index";

/** What staging ran before the image `opscrew-staging` names: built by run 499 from main. */
const BEFORE = digestOf("staging-before");
const BEFORE_COMMIT = commitOf("staging-before");

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

/** The promote world whose staging has a crash-loop rollback on its server. */
async function world(options: PromoteWorldOptions = {}) {
  const base = await promoteWorld({ staging: withCrashLoop, ...options });
  base.github.build(BEFORE, { runId: 499, commit: BEFORE_COMMIT });
  await recordServerAddress(environmentPaths(base.deps.paths, "staging"), { ipv4: SERVER_IPV4 });
  const server = new CrashLoopServer(STAGING_IMAGE);
  const run = (given: Partial<PromoteOptions> = {}) =>
    promote(base.deps, {
      target: "prod",
      ...given,
      services: { ...base.services, remote: server.remote },
    });
  /** Nothing was asked, deployed or recorded. */
  const untouched = async () => {
    expect(base.handler.requests).toEqual([]);
    expect(base.github.dispatches).toEqual([]);
    expect(await recordedPromotion(base.deps.paths)).toBeUndefined();
  };
  return { ...base, server, run, untouched };
}

describe("promote from a source with a crash-loop rollback (#557)", () => {
  it("promotes the labelled image once the source's server says it runs it", async () => {
    const w = await world();
    expect(await w.run()).toMatchObject({ status: "deployed", digest: STAGING_IMAGE });
    expect(w.server.commands).toHaveLength(1);
    const [request] = w.handler.requests as [ApprovalRequest];
    expect(request.title).toBe("Deploy the image staging runs to prod");
    expect(request.details).toContain("  the image staging runs (labelled opscrew-staging)");
  });

  it("refuses after an automatic rollback, says why and names both ways on", async () => {
    const w = await world();
    w.server.goBack(STAGING_IMAGE, BEFORE);
    const error = await failure(w.run());
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toBe(
      `staging's crash-loop rollback went back from ${STAGING_IMAGE} at 2026-12-20 10:00 UTC (${CRASH_REASON.slice(0, -1)}), and staging's server runs ${BEFORE} now, so the label opscrew-staging names an image staging no longer runs. Nothing was deployed.`,
    );
    expect(error.hint).toBe(
      `Deploy a fixed release to staging, then run \`opscrew promote --to prod\` again. Or promote the release staging runs now: \`opscrew promote --to prod --digest ${BEFORE}\`.`,
    );
    await w.untouched();
  });

  it("still refuses once the deploys were resumed: the server keeps the earlier image", async () => {
    const w = await world();
    w.server.goBack(STAGING_IMAGE, BEFORE);
    w.server.resume();
    const error = await failure(w.run());
    expect(error.message).toContain(`went back from ${STAGING_IMAGE}`);
    expect(error.hint).toContain(`--digest ${BEFORE}`);
    await w.untouched();
  });

  it("deploys the image it went back to with --digest, and says so in the approval", async () => {
    const w = await world();
    w.server.goBack(STAGING_IMAGE, BEFORE);
    expect(await w.run({ digest: BEFORE })).toEqual({
      status: "deployed",
      digest: BEFORE,
      runUrl: DEPLOY_RUN_URL,
    });
    const [request] = w.handler.requests as [ApprovalRequest];
    expect(request.title).toBe("Deploy the image staging runs to prod");
    expect(request.details).toContain(
      `  the image staging's server runs: its crash-loop rollback went back from ${STAGING_IMAGE} at 2026-12-20 10:00 UTC (${CRASH_REASON.slice(0, -1)}). The label opscrew-staging still names that one`,
    );
    expect(request.details).toContain(BEFORE_COMMIT);
    expect(request.details).not.toContain("(labelled opscrew-staging)");
    expect(w.github.dispatches[0]?.inputs).toEqual({
      digest: BEFORE,
      tag: `${BEFORE_COMMIT}-staging`,
    });
    expect(await recordedPromotion(w.deps.paths)).toMatchObject({
      digest: BEFORE,
      source: "staging",
    });
  });

  it("checks that image as any other: its provenance, and the target's parts", async () => {
    const w = await world();
    w.server.goBack(STAGING_IMAGE, BEFORE);
    w.github.provenance.delete(BEFORE);
    expect((await failure(w.run({ digest: BEFORE }))).message).toContain("provenance");
    await w.untouched();
  });

  it("refuses the release that was taken back by its digest too, and an image nothing runs", async () => {
    const w = await world();
    w.server.goBack(STAGING_IMAGE, BEFORE);
    const back = await failure(w.run({ digest: STAGING_IMAGE }));
    expect(back.message).toContain(`crash-loop rollback went back from ${STAGING_IMAGE}`);
    const other = await failure(w.run({ digest: digestOf("unknown") }));
    expect(other.message).toBe(
      `${digestOf("unknown")} is neither the image staging runs (its server: ${BEFORE}) nor prod's previous image (opscrew-prod-previous: ${PREVIOUS_IMAGE}), so OpsCrew will not deploy it. Nothing was deployed.`,
    );
    expect(other.hint).toContain(
      `Run \`opscrew promote --to prod --digest ${BEFORE}\` to deploy the image staging runs`,
    );
    await w.untouched();
  });

  it("rolls the target back to its previous image without asking the source's server", async () => {
    const w = await world();
    w.server.error = () => new Error("not to be asked");
    await w.run({ digest: PREVIOUS_IMAGE });
    expect(w.server.commands).toEqual([]);
    expect(w.handler.requests[0]?.title).toBe("Roll prod back to its previous image");
  });

  it("refuses while the server's image differs from the label for another reason", async () => {
    const w = await world();
    w.server.image = `ghcr.io/acme/shop@${BEFORE}`;
    const error = await failure(w.run());
    expect(error.message).toBe(
      `staging's server runs ${BEFORE}, and the label opscrew-staging names ${STAGING_IMAGE}, so the label doesn't say what staging runs. Nothing was deployed.`,
    );
    await w.untouched();
  });

  it("refuses either image while the automatic rollback failed or did not finish", async () => {
    for (const how of ["failed", "unfinished"] as const) {
      const w = await world();
      w.server.goBack(STAGING_IMAGE, BEFORE);
      if (how === "failed") {
        w.server.pause = { ...w.server.pause, reason: "crash-loop-rollback-failed" };
      } else {
        w.server.pause = undefined;
      }
      for (const digest of [undefined, STAGING_IMAGE, BEFORE]) {
        const error = await failure(w.run(digest === undefined ? {} : { digest }));
        expect(error.message).toBe(
          `staging's crash-loop rollback from ${STAGING_IMAGE} ${how === "failed" ? "failed" : "has not finished"}, so OpsCrew can't tell which release staging runs. Nothing was deployed.`,
        );
        expect(error.hint).toContain("opscrew status --env staging");
      }
      await w.untouched();
    }
  });

  describe("when the source's server can't be read", () => {
    const unread = (host: string) => new Error(`ssh: connect to host ${host} port 22: timed out.`);

    it("doesn't take the label's image for the one the source runs", async () => {
      const w = await world();
      w.server.error = unread;
      const error = await failure(w.run());
      expect(error.message).toBe(
        `OpsCrew couldn't ask staging's server which release it runs (ssh: connect to host the server port 22: timed out). Its crash-loop rollback may have gone back from ${STAGING_IMAGE}, which the label opscrew-staging names, so OpsCrew doesn't promote that image as the one staging runs. Nothing was deployed.`,
      );
      expect(error.hint).toBe(
        `Check the server with \`opscrew status --env staging\`, then run \`opscrew promote --to prod\` again. To deploy that image without knowing whether staging still runs it, name it: \`opscrew promote --to prod --digest ${STAGING_IMAGE}\`.`,
      );
      expect(w.deps.reporter.text()).not.toContain(SERVER_IPV4);
      await w.untouched();
    });

    it("deploys that image when --digest names it, saying what it couldn't check", async () => {
      const w = await world();
      w.server.exitCode = 255;
      await w.run({ digest: STAGING_IMAGE });
      const [request] = w.handler.requests as [ApprovalRequest];
      expect(request.title).toBe("Deploy the image labelled opscrew-staging to prod");
      expect(request.details).toContain(
        "  the image staging's last healthy deploy labelled opscrew-staging. OpsCrew couldn't ask staging's server",
      );
      expect(request.details).not.toContain("the image staging runs");
      expect((await failure(w.run({ digest: BEFORE }))).message).toContain("couldn't ask");
    });

    it("doesn't count an approval given while the server still answered", async () => {
      const w = await world({ approve: () => false });
      await failure(w.run());
      const approveHash = w.handler.requests[0]?.planHash as string;
      w.server.exitCode = 255;
      const error = await failure(w.run({ digest: STAGING_IMAGE, approveHash }));
      expect(error.code).toBe("PLAN_NOT_APPROVED");
      expect(error.message).toContain("staging's server");
      expect(w.handler.requests).toHaveLength(1);
    });

    it("says so on a computer that doesn't know the server", async () => {
      const base = await promoteWorld({ staging: withCrashLoop });
      const error = await failure(promote(base.deps, { target: "prod", services: base.services }));
      expect(error.message).toContain("OpsCrew couldn't ask staging's server");
    });

    it("counts an image of another repository as one it can't tell", async () => {
      const w = await world();
      w.server.image = `ghcr.io/acme/other@${STAGING_IMAGE}`;
      expect((await failure(w.run())).message).toContain("OpsCrew couldn't ask staging's server");
    });
  });

  it("makes no connection for a source without the controller", async () => {
    const w = await world({ staging: (plan) => plan });
    w.server.goBack(STAGING_IMAGE, BEFORE);
    expect(await w.run()).toMatchObject({ digest: STAGING_IMAGE });
    expect(w.server.commands).toEqual([]);
    expect(w.handler.requests[0]?.details).toContain(
      "  the image staging runs (labelled opscrew-staging)",
    );
  });

  it("makes none for a source in the user's Portainer or on this computer either", async () => {
    const { portainerPlan } = await import("../testing");
    const w = await world({
      staging: (plan) => DeployPlanSchema.parse({ ...plan, target: portainerPlan().target }),
    });
    // The target's parts differ then; what counts is that the server was never asked.
    await w.run().catch(() => undefined);
    expect(w.server.commands).toEqual([]);
  });
});
