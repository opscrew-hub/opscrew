import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { exists, resolveProjectPaths } from "@opscrew/core";
import { afterEach, describe, expect, it } from "vitest";
import { hostPlanFile } from "../shared/host-plan";
import { testPlan } from "../testing";
import {
  keepShownHashes,
  notCheckedText,
  PLAN_FIELDS,
  pendingPlans,
  RESULT_FIELDS,
  restText,
  shownHashFile,
} from "./pending-plans";
import { stackPlanFile } from "./portainer";
import type { ProvisionResult, SavedPlan } from "./types";

const HINTS = { host: "Plan again.", stack: "Plan again.", local: "Plan again." };
const hash = (index: number) => index.toString(16).padStart(2, "0").repeat(32);

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

async function project() {
  const root = await mkdtemp(path.join(tmpdir(), "opscrew-pending-"));
  folders.push(root);
  const paths = resolveProjectPaths(root, { env: { OPSCREW_HOME: path.join(root, "home") } });
  await mkdir(paths.files.plansDir, { recursive: true });
  const host = (value: string, state = "change") =>
    writeFile(hostPlanFile(paths, value), JSON.stringify({ steps: [{ id: "step", state }] }));
  const engine = (value: string, plan: Partial<SavedPlan> = {}) =>
    writeFile(
      path.join(paths.files.plansDir, `plan-${value.slice(0, 12)}.tfplan.json`),
      JSON.stringify({
        planHash: value,
        target: { projectId: paths.projectId, environment: "prod" },
        planFile: path.join(paths.files.plansDir, `plan-${value.slice(0, 12)}.tfplan`),
        dir: root,
        engine: { name: "tofu", version: "1.10.0", binary: "tofu" },
        createdAt: "2026-12-23T10:00:00.000Z",
        changes: [{ address: "a.b", type: "a", name: "b", provider: "p", action: "create" }],
        counts: { create: 1, update: 0, delete: 0, replace: 0 },
        hasDestroy: false,
        policy: [],
        planJson: {},
        ...plan,
      }),
    );
  return { paths, host, engine };
}

const result = (fields: Partial<ProvisionResult>): ProvisionResult => ({
  applied: false,
  outputs: {},
  ...fields,
});

describe("the plans a --plan-only run leaves to approve", () => {
  it("names every field of the result that holds a plan's hash, by its name", () => {
    // The table's type asks for every field; this asks that none that looks like a hash is waved off.
    const waved = Object.entries(RESULT_FIELDS)
      .filter(([, kind]) => kind === null)
      .map(([field]) => field);
    expect(waved.filter((field) => /hash/i.test(field))).toEqual([]);
    expect(PLAN_FIELDS).toContain("serverHostPlanHashes");
  });

  it("lists each server's and private network's host plan that changes something", async () => {
    const { paths, host } = await project();
    await host(hash(1));
    await host(hash(2), "ok");
    await host(hash(3));
    const pending = await pendingPlans(
      paths,
      testPlan(),
      result({ serverHostPlanHashes: [hash(1), hash(2), hash(3)] }),
      HINTS,
    );
    expect(pending).toEqual([
      {
        field: "serverHostPlanHashes",
        label: "host plan for one of the app's servers",
        hash: hash(1),
        confirm: [],
      },
      {
        field: "serverHostPlanHashes",
        label: "host plan for one of the app's servers",
        hash: hash(3),
        confirm: [],
      },
    ]);
  });

  it("lists a plan in every field, in the order they apply", async () => {
    const { paths, host, engine } = await project();
    const fields = PLAN_FIELDS.filter((field) => field !== "localPlanHash");
    const lists = new Set([
      "hostingPlanHashes",
      "runnerHostPlanHashes",
      "serverHostPlanHashes",
      "swarmStepPlanHashes",
    ]);
    const all: Record<string, unknown> = {};
    for (const [index, field] of fields.entries()) {
      const value = hash(index + 1);
      all[field] = lists.has(field) ? [value] : value;
      if (field === "planHash") await engine(value);
      else if (field === "stackPlanHash") {
        await writeFile(
          stackPlanFile(paths, value),
          JSON.stringify({ changes: [{ state: "change" }] }),
        );
      } else await host(value);
    }
    const pending = await pendingPlans(paths, testPlan(), result(all), HINTS);
    expect(pending.map(({ field }) => field)).toEqual(fields);
    expect(pending.every(({ label }) => label.length > 0)).toBe(true);
    const order = (field: string) => pending.findIndex((plan) => plan.field === field);
    expect(order("cloudflarePlanHash")).toBeLessThan(order("planHash"));
    expect(order("planHash")).toBeLessThan(order("hostPlanHash"));
    expect(order("hostPlanHash")).toBeLessThan(order("serverHostPlanHashes"));
  });

  it("is empty when no plan changes anything", async () => {
    const { paths, host, engine } = await project();
    await engine(hash(1), {
      changes: [],
      counts: { create: 0, update: 0, delete: 0, replace: 0 },
    });
    await host(hash(2), "ok");
    const pending = await pendingPlans(
      paths,
      testPlan(),
      result({ planHash: hash(1), hostPlanHash: hash(2), serverHostPlanHashes: [hash(2)] }),
      HINTS,
    );
    expect(pending).toEqual([]);
  });

  it("says which names a deleting plan needs typed", async () => {
    const { paths, engine } = await project();
    await engine(hash(1), {
      hasDestroy: true,
      changes: [{ address: "a.b", type: "a", name: "b", provider: "p", action: "delete" }],
      counts: { create: 0, update: 0, delete: 1, replace: 0 },
    });
    const pending = await pendingPlans(
      paths,
      testPlan(),
      result({
        planHash: hash(1),
        homeRecordsPlanHashes: [hash(2), hash(4)],
        uptimePlanHash: hash(3),
      }),
      HINTS,
    );
    expect(pending.map(({ field, confirm }) => [field, confirm])).toEqual([
      ["uptimePlanHash", []],
      ["homeRecordsPlanHashes", ["shop"]],
      ["homeRecordsPlanHashes", ["shop"]],
      ["planHash", ["shop"]],
    ]);
  });

  it("asks for the app's name whenever a plan puts an empty server in the place of a lost one", async () => {
    const { paths, engine } = await project();
    const provider = "registry.opentofu.org/hetznercloud/hcloud";
    const server = {
      address: "module.server.hcloud_server.this",
      type: "hcloud_server",
      name: "this",
      provider,
      action: "create" as const,
    };
    const left = {
      address: "module.server_worker1.hcloud_firewall.this",
      type: "hcloud_firewall",
      name: "this",
      provider,
      action: "delete" as const,
    };
    const confirms = async (plan: Partial<SavedPlan>) => {
      await engine(hash(1), plan);
      const pending = await pendingPlans(
        paths,
        testPlan({ deployed: true }),
        result({ planHash: hash(1) }),
        HINTS,
      );
      return pending.map(({ confirm, deletes }) => [confirm, deletes]);
    };
    expect(
      await confirms({
        hasDestroy: true,
        changes: [server, left],
        counts: { create: 1, update: 0, delete: 1, replace: 0 },
      }),
    ).toEqual([[["shop", "shop-worker1"], true]]);
    expect(await confirms({ changes: [server] })).toEqual([[["shop"], undefined]]);
  });

  it("says which names a plan needs typed that provision named, and whether it deletes", async () => {
    const { paths, host } = await project();
    await host(hash(1));
    const pending = await pendingPlans(
      paths,
      testPlan(),
      result({
        serverHostPlanHashes: [hash(1)],
        dataMovePlanHash: hash(2),
        typedNames: {
          [hash(1)]: { phrase: "shop", deletes: true },
          [hash(2)]: { phrase: "shop-production", deletes: false },
        },
      }),
      HINTS,
    );
    expect(pending.map(({ field, confirm, deletes }) => [field, confirm, deletes])).toEqual([
      ["serverHostPlanHashes", ["shop"], true],
      ["dataMovePlanHash", ["shop-production"], undefined],
    ]);
  });

  it("keeps the hash of each plan shown without a file of its own, and no other", async () => {
    const { paths, host } = await project();
    await host(hash(1));
    await keepShownHashes(
      paths,
      result({ serverHostPlanHashes: [hash(1)], uptimePlanHash: hash(2) }),
    );
    expect(await exists(shownHashFile(paths, hash(2)))).toBe(true);
    expect(await exists(shownHashFile(paths, hash(1)))).toBe(false);
  });

  it("stops on a damaged host plan instead of passing it over", async () => {
    const { paths } = await project();
    await writeFile(hostPlanFile(paths, hash(1)), "not a plan");
    await expect(
      pendingPlans(paths, testPlan(), result({ serverHostPlanHashes: [hash(1)] }), HINTS),
    ).rejects.toMatchObject({ code: "ARTIFACT_INVALID", hint: "Plan again." });
  });
});

describe("what a --plan-only run without a plan to approve says", () => {
  const say = (fields: Partial<ProvisionResult>) =>
    restText(result(fields), "opscrew provision", "`opscrew secure` and `opscrew verify`");

  it("has nothing more to say when everything was looked at and nothing is left", () => {
    expect(say({})).toBeUndefined();
    expect(notCheckedText(result({}))).toBeUndefined();
  });

  it("says that something is left only when something is", () => {
    const text = say({
      later: [
        {
          plan: "the server's host plan",
          why: "The host plan follows once the server exists.",
        },
      ],
    });
    expect(text).toContain("something is left");
    expect(text).toContain("The host plan follows once the server exists.");
    expect(text).toContain("`opscrew provision` goes on from what is there");
  });

  it("lets an app go on when OpsCrew only couldn't look at something", () => {
    const text = say({
      notChecked: [{ text: "The previews' host plan (no token)", plan: "the previews' host plan" }],
    });
    expect(text).not.toContain("something is left");
    expect(text).toContain("No plan waits for approval.");
    expect(text).toContain("Not checked here: The previews' host plan (no token).");
    expect(text).toContain("If opscrew/plan.yaml changed since `opscrew provision` last ran");
    expect(text).toContain("go on with `opscrew secure` and `opscrew verify`");
  });

  it("keeps the two apart when both apply", () => {
    const text = say({
      later: [{ noPlan: "a fixture", why: "The move isn't finished." }],
      notChecked: [{ text: "The filters (offline)", plan: "the filters" }],
    });
    expect(text).toContain("something is left. The move isn't finished.");
    expect(text).toContain("Not checked here: The filters (offline).");
  });
});
