import type { ApprovalRequest } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { environmentPaths } from "../environments";
import { recordServerAddress } from "../shared";
import {
  CRASH_REASON,
  CrashLoopServer,
  STUCK_REASON,
  withCrashLoop,
} from "../shared/__fixtures__/crash-loop-server";
import { recordApprovedControllerHash } from "../status/controllers";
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

  describe("while the server has an image that never passed its deploy", () => {
    /** Neither a plain promotion nor that image's digest goes through, and no hint offers it. */
    async function refusesBoth(w: Awaited<ReturnType<typeof world>>, says: string) {
      for (const digest of [undefined, BEFORE]) {
        const error = await failure(w.run(digest === undefined ? {} : { digest }));
        expect(error.message).toContain(says);
        expect(error.hint).not.toContain(BEFORE);
      }
      await w.untouched();
    }

    it("refuses it while its deploy runs or after it failed", async () => {
      const w = await world();
      w.server.start(BEFORE);
      await refusesBoth(w, "no record that its deploy finished");
    });

    it("refuses it on staging's first deploy, with no label yet", async () => {
      const w = await world();
      w.github.tags.delete("opscrew-staging");
      w.server.start(BEFORE);
      w.server.release = undefined;
      const error = await failure(w.run({ digest: BEFORE }));
      expect(error.message).toContain(BEFORE);
      expect(error.hint).not.toContain(BEFORE);
      await w.untouched();
    });

    it("refuses it once it runs there but nothing labelled it: its last checks may still run", async () => {
      const w = await world();
      w.server.finish(BEFORE);
      await refusesBoth(w, "has not labelled it");
    });

    it("offers nothing while a fix is deployed after the server went back", async () => {
      const w = await world();
      w.server.goBack(STAGING_IMAGE, digestOf("older"));
      w.server.resume();
      w.server.start(BEFORE);
      await refusesBoth(w, "no record that its deploy finished");
    });

    it("refuses the release it went back from while that one is deployed again", async () => {
      const w = await world();
      w.server.goBack(STAGING_IMAGE, BEFORE);
      w.server.resume();
      w.server.start(STAGING_IMAGE);
      const error = await failure(w.run({ digest: STAGING_IMAGE }));
      expect(error.message).toContain("no record that its deploy finished");
      await w.untouched();
    });

    it("can't tell when the login can't read the server's record", async () => {
      const w = await world();
      w.server.start(BEFORE);
      w.server.release = "unreadable";
      expect((await failure(w.run())).message).toContain("OpsCrew couldn't ask staging's server");
    });

    it("goes by the controller's own record when the login can't read the server's", async () => {
      const w = await world();
      w.server.goBack(STAGING_IMAGE, BEFORE);
      w.server.release = "unreadable";
      const plain = await failure(w.run());
      expect(plain.message).toContain(`crash-loop rollback went back from ${STAGING_IMAGE}`);
      expect(plain.hint).toContain(`--digest ${BEFORE}`);
      expect(plain.hint).not.toContain(STAGING_IMAGE);
      expect((await failure(w.run({ digest: STAGING_IMAGE }))).code).toBe("PHASE_PRECONDITION");
      await w.untouched();
      expect(await w.run({ digest: BEFORE })).toMatchObject({ digest: BEFORE });
    });

    it("offers no digest when it can't read that record either and .env names another image", async () => {
      const w = await world();
      // After `opscrew rollback --resume`: the pause is gone, the rest is closed to this login.
      w.server.start(BEFORE);
      w.server.release = "unreadable";
      const error = await failure(w.run());
      expect(error.message).toContain(`.env names ${BEFORE}`);
      expect(error.hint).not.toContain("--digest");
      await w.untouched();
    });

    it("refuses both when that record names another release than the server has now", async () => {
      // A fix is deployed, or the release it took back is deployed again.
      for (const now of [BEFORE, STAGING_IMAGE]) {
        const w = await world();
        w.server.goBack(STAGING_IMAGE, digestOf("older"));
        w.server.start(now);
        w.server.release = "unreadable";
        for (const digest of [undefined, STAGING_IMAGE, BEFORE]) {
          const error = await failure(w.run(digest === undefined ? {} : { digest }));
          expect(error.message).toContain(`crash-loop rollback went back from ${STAGING_IMAGE}`);
          expect(error.message).toContain("this login can't read");
          expect(error.hint).not.toContain("--digest");
        }
        await w.untouched();
      }
    });

    it("still promotes the label from a server an older OpsCrew deployed to, saying so", async () => {
      const w = await world();
      w.server.release = undefined;
      await w.run();
      expect(w.handler.requests[0]?.title).toBe("Deploy the image staging runs to prod");

      const other = await world();
      other.server.start(BEFORE);
      other.server.release = undefined;
      expect((await failure(other.run({ digest: BEFORE }))).hint).not.toContain(BEFORE);
      await other.run();
      expect(other.github.dispatches[0]?.inputs).toMatchObject({ digest: STAGING_IMAGE });
      const [request] = other.handler.requests as [ApprovalRequest];
      expect(request.title).toBe("Deploy the image labelled opscrew-staging to prod");
      expect(request.details).toContain("has no record of any finished deploy");
    });
  });

  describe("when the release that runs crashed there", () => {
    async function again() {
      const w = await world();
      w.server.goBack(STAGING_IMAGE, BEFORE);
      w.server.resume();
      w.server.finish(STAGING_IMAGE);
      return w;
    }

    it("refuses a plain promotion of a release that was taken back and deployed again", async () => {
      const w = await again();
      const error = await failure(w.run());
      expect(error.message).toContain(
        `staging's crash-loop rollback went back from ${STAGING_IMAGE}`,
      );
      expect(error.hint).toContain(`--digest ${STAGING_IMAGE}`);
      await w.untouched();
    });

    it("deploys it with --digest, and the approval and its hash say it", async () => {
      const w = await again();
      await w.run({ digest: STAGING_IMAGE });
      const [request] = w.handler.requests as [ApprovalRequest];
      expect(request.details).toContain(`crash-loop rollback went back from ${STAGING_IMAGE}`);

      const plain = await world({ approve: () => false });
      await failure(plain.run());
      const approveHash = plain.handler.requests[0]?.planHash as string;
      expect(request.planHash).not.toBe(approveHash);
    });

    it("does the same for one that crashes while the controller can't go back", async () => {
      const w = await world();
      w.server.stuck(STAGING_IMAGE);
      const error = await failure(w.run());
      expect(error.message).toContain("kept restarting");
      expect(error.message).toContain(STUCK_REASON.slice(0, -1));
      await w.untouched();
      await w.run({ digest: STAGING_IMAGE });
      expect(w.handler.requests[0]?.details).toContain("kept restarting");
    });

    it("doesn't offer the release it went back to when that one crashes too", async () => {
      const w = await world();
      w.server.goBack(STAGING_IMAGE, BEFORE);
      w.server.stuck(BEFORE);
      expect((await failure(w.run())).hint).not.toContain(BEFORE);
      await w.run({ digest: BEFORE });
      expect(w.handler.requests[0]?.details).toContain("kept restarting");
    });

    it("says it when prod goes back to a release staging took back", async () => {
      const w = await world();
      w.github.tags.set("opscrew-prod-previous", STAGING_IMAGE);
      w.server.goBack(STAGING_IMAGE, BEFORE);
      await w.run({ digest: STAGING_IMAGE });
      const [request] = w.handler.requests as [ApprovalRequest];
      expect(request.title).toBe("Roll prod back to its previous image");
      expect(request.details).toContain(
        `Staging's crash-loop rollback went back from ${STAGING_IMAGE}`,
      );
    });
  });

  describe("an approval given before the source's server changed", () => {
    it("doesn't count once the server went back to that same image", async () => {
      const w = await world({ approve: () => false });
      w.github.tags.set("opscrew-staging", BEFORE);
      w.server.finish(BEFORE);
      await failure(w.run());
      const approveHash = w.handler.requests[0]?.planHash as string;
      w.github.tags.set("opscrew-staging", STAGING_IMAGE);
      w.server.goBack(STAGING_IMAGE, BEFORE);
      const error = await failure(w.run({ digest: BEFORE, approveHash }));
      expect(error.code).toBe("PLAN_NOT_APPROVED");
      expect(error.message).toContain(`went back from ${STAGING_IMAGE}`);
    });

    it("doesn't say that a server without a record doesn't answer", async () => {
      const w = await world({ approve: () => false });
      await failure(w.run());
      const approveHash = w.handler.requests[0]?.planHash as string;
      w.server.start(BEFORE);
      w.server.release = undefined;
      const error = await failure(w.run({ approveHash }));
      expect(error.code).toBe("PLAN_NOT_APPROVED");
      expect(error.message).toContain("has no record of any finished deploy");
      expect(error.message).not.toContain("answered then");
    });
  });

  it("still asks the server while this computer has the approved recipe of a rollback the plan turned off", async () => {
    const w = await world({ staging: (plan) => plan });
    const paths = environmentPaths(w.deps.paths, "staging");
    await recordApprovedControllerHash(paths, "crash-loop", "a".repeat(64));
    w.server.goBack(STAGING_IMAGE, BEFORE);
    expect((await failure(w.run())).message).toContain("crash-loop rollback went back from");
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
});
