// The words of the label's approval (#774), in the cases a whole move seldom shows.
import type { ApprovalRequest } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { listedRunner, testPlan } from "../testing";
import { approveLabelMove, type LabelSide, planLabelMove } from "./label";

const LABEL = "opscrew-shop-prod";
const OLD = "0000000a-shop-prod";
const NEW = "0000000b-shop-prod";
const plan = testPlan();
const old: LabelSide = { words: "your old server", name: OLD, installedEarlier: true };
const fresh: LabelSide = { words: "your new server", name: NEW };

async function asked(
  runners: ReturnType<typeof listedRunner>[],
  from: LabelSide,
  to: LabelSide,
  installs: boolean,
): Promise<string> {
  let details = "";
  const repository = { api: { listRunners: async () => runners }, owner: "acme", repo: "shop" };
  const move = await planLabelMove(repository as never, plan, { from, to });
  const approvals = {
    request: async (request: ApprovalRequest) => {
      details = request.details ?? "";
      return { approved: true };
    },
  };
  const run = { from, to, installs, command: "opscrew retarget", after: "" };
  await approveLabelMove({ approvals } as never, plan, move, run);
  return details;
}

describe("the approval of the label's move", () => {
  it("an abort without the old runner at GitHub promises none", async () => {
    const said = await asked([listedRunner(2, NEW, LABEL)], fresh, old, false);
    expect(said).toContain("GitHub lists no runner of your old server");
    expect(said).not.toContain("when it is installed");
  });

  it("a runner without a known name is called that once", async () => {
    const { name: _name, ...unnamed } = fresh;
    const said = await asked([listedRunner(1, OLD, LABEL)], old, unnamed, true);
    expect(said).toContain("The runner on your new server gets it when it is installed");
    expect(said).not.toContain("The runner the runner");
  });

  it("only the old server's runner is said to be on it", async () => {
    const two = [listedRunner(1, OLD, LABEL), listedRunner(3, "spare", LABEL)];
    expect(await asked(two, old, fresh, true)).toContain(
      `OpsCrew takes it off the runner ${OLD} on your old server and the runner spare, which has it too.`,
    );
  });

  it("a runner that has the label already keeps it", async () => {
    const both = [listedRunner(1, OLD, LABEL), listedRunner(2, NEW, LABEL)];
    const said = await asked(both, old, fresh, true);
    expect(said).toContain(`The runner ${NEW} on your new server has it already`);
    expect(said).not.toContain("In between");
  });
});
