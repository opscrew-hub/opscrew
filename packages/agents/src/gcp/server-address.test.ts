import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ManagedCloudStatusSummary } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import type { ScriptedApprovalHandler } from "../testing";
import {
  managedCloudProject,
  provisionManagedCloud,
  writeManagedState,
} from "../testing/managed-cloud";
import { runGcpDrift } from "./operations";

const LENT = "203.0.113.7";
const SERVER = "google_compute_instance.app";
const RESERVED = "google_compute_address.app";
/** What an app of this version has beside the server, so nothing else of it needs a stop. */
const OTHERS = ["google_project_iam_member.deploy_reads_project"];

const answer = (status: string, address?: string): ManagedCloudStatusSummary => ({
  healthy: status === "RUNNING",
  region: "europe-west1",
  compute: { kind: "compute-engine", status, ...(address === undefined ? {} : { address }) },
  services: [],
});

/** `opscrew provision` of an app on Compute Engine whose state holds `resources`. */
async function provisioned(
  resources: readonly string[],
  readStatus: () => Promise<ManagedCloudStatusSummary>,
) {
  const made = await managedCloudProject("gcp", {
    setFlags: ["compute=compute-engine"],
    outputs: { app_endpoint: "198.51.100.1" },
    cloud: { readStatus, runningVariables: async () => [] },
  });
  const { deps, plan, engine, cloud } = made;
  await writeManagedState(deps, plan);
  engine.resources = [...resources];
  const sent: (string | undefined)[] = [];
  const { plan: planned } = engine;
  engine.plan = async (dir, file, options) => {
    sent.push(options?.env?.TF_VAR_server_address);
    return planned(dir, file, options);
  };
  const change = { before: { machine_type: "e2-small" }, after: { machine_type: "e2-medium" } };
  const type = "google_compute_instance";
  engine.pending = [{ address: SERVER, type, name: "app", provider: "google", action: "update" }];
  engine.pendingJson = [{ address: SERVER, type, change }];
  const reads = cloud.calls.filter(({ method }) => method === "readStatus").length;
  await provisionManagedCloud("gcp", deps, { plan, engine, secrets: [] });
  const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
  return {
    ...made,
    sent,
    asked: cloud.calls.filter(({ method }) => method === "readStatus").length - reads,
    approval: requests.filter(({ kind }) => kind === "iac-apply").at(-1)?.details ?? "",
    compute: await readFile(join(deps.paths.root, plan.infra.dir, "compute.tf"), "utf8"),
  };
}

describe("the public address of an app's server on Google Cloud (#575)", () => {
  it("reserves the one the server has now, whatever the last apply said, in no file", async () => {
    const { sent, approval, compute } = await provisioned([SERVER, ...OTHERS], async () =>
      answer("RUNNING", LENT),
    );
    expect(sent).toEqual([LENT]);
    expect(compute).toContain(`resource "google_compute_address" "app"`);
    expect(compute).not.toContain(LENT);
    expect(approval).toContain("reserves the public address the app's server has");
    expect(approval).toContain("stops and starts it");
    expect(approval).not.toContain("another address");
  });

  it.each([
    ["is stopped", async () => answer("TERMINATED"), "TERMINATED"],
    [
      "can't be read",
      async () => {
        throw new Error("no permission");
      },
      "no permission",
    ],
  ])("leaves it as it is when the server %s, and says so", async (_name, read, says) => {
    const { sent, approval, compute, deps, plan, services } = await provisioned(
      [SERVER, ...OTHERS],
      read,
    );
    expect(sent).toEqual([undefined]);
    expect(compute).not.toContain("google_compute_address");
    expect(deps.reporter.text()).toContain(says);
    expect(deps.reporter.text()).toContain("leaves its address as it is");
    expect(approval).toContain("It may get another address with that");
    // Those files are what this version writes, so drift reports none of them.
    const drift = await runGcpDrift(deps, {
      plan,
      engine: await services.engine(),
      githubRepo: "acme/shop",
    });
    expect(drift.files.changed.filter((file) => file.endsWith("compute.tf"))).toEqual([]);
  });

  it.each([
    ["a new app", []],
    ["a reserved one", [SERVER, RESERVED, ...OTHERS]],
  ])("reads nothing for %s", async (_name, resources) => {
    const { sent, asked, approval, compute } = await provisioned(resources, async () =>
      answer("RUNNING", LENT),
    );
    expect([sent, asked]).toEqual([[undefined], 0]);
    expect(compute).toContain("nat_ip = google_compute_address.app.address");
    expect(approval).not.toContain("reserves the public address");
  });
});
