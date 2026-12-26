/**
 * Another domain for an app on a cloud's own server (#607), which has no validation records that
 * name the one before: two whole runs of `opscrew provision`, where the first leaves what the second
 * needs to know.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import type { IacEngine } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runDestroy } from "../destroy/run";
import { fakeManagedZone } from "../shared/__fixtures__/cloudflare-zone";
import { projectRunner, readyRemote, type ScriptedApprovalHandler } from "../testing";
import { managedCloudProject, writeManagedState } from "../testing/managed-cloud";
import { runProvision } from "./run";

const OLD = "shop.example.com";
const NEW = "store.example.com";
const IP = "203.0.113.9";
const EC2 = "ec2-203-0-113-9.eu-central-1.compute.amazonaws.com";

const SERVERS = [
  {
    id: "aws",
    setFlags: ["compute.service=ec2-compose"],
    outputs: { app_endpoint: EC2, instance_public_ip: IP },
    record: `CNAME ${OLD} ${EC2}`,
  },
  {
    id: "gcp",
    setFlags: ["compute=compute-engine"],
    outputs: { app_endpoint: IP },
    record: `A ${OLD} ${IP}`,
  },
  {
    id: "azure",
    setFlags: ["compute=vm-compose"],
    outputs: { static_ip: IP, app_fqdn: "shop.westeurope.cloudapp.azure.com" },
    record: `A ${OLD} ${IP}`,
  },
] as const;

describe.each(SERVERS)("another domain for an app on a server of $id", (server) => {
  /** The app with its domain on Cloudflare, not provisioned at a domain yet. */
  const project = async () => {
    const cf = fakeManagedZone();
    const made = await managedCloudProject(server.id, {
      setFlags: server.setFlags,
      outputs: server.outputs,
      fetch: cf.fake.fetch,
      env: {
        CLOUDFLARE_API_TOKEN: cf.token,
        APP_SECRET: fakeSecret("generic-password", "domain app"),
        DATABASE_URL: "postgres://app@db.internal:5432/app",
      },
      runner: projectRunner(),
    });
    const { deps, engine } = made;
    const file = deps.paths.files.plan;
    const at = async (domain: string | undefined) => {
      const plan: DeployPlan = await readArtifact("plan", file);
      const dns =
        domain === undefined
          ? { provider: "none" as const, proxied: false, www: false }
          : { ...plan.dns, provider: "cloudflare" as const, domain, zone: "example.com" };
      await writeArtifact("plan", file, { ...plan, dns });
      await writeManagedState(deps, plan, { outputs: engine.outputs });
    };
    const provision = () =>
      runProvision(deps, {
        push: false,
        secrets: false,
        services: {
          engine: async () => engine,
          github: null,
          sharedCloudflare: cf.managed.client as never,
          tcpConnect: async () => true,
          remote: readyRemote,
          sleep: async () => undefined,
        },
      });
    const destroy = () => {
      const gone = {
        address: "module.app.server",
        type: "server",
        name: "server",
        provider: server.id,
        action: "delete" as const,
      };
      const destroying: IacEngine = {
        ...engine,
        plan: async (dir, planFile, options) => {
          const summary = await engine.plan(dir, planFile, options);
          return options?.destroy === true ? { ...summary, changes: [gone] } : summary;
        },
      };
      return runDestroy(deps, { services: { engine: async () => destroying } });
    };
    const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
    const deletions = () => requests.filter(({ title }) => title.startsWith("Delete the"));
    return { ...cf, deps, at, provision, destroy, deletions };
  };

  it("deletes the record at the domain the run before finished with", async () => {
    const s = await project();
    await s.at(OLD);
    await s.provision();
    expect(s.records()).toEqual([server.record]);

    await s.at(NEW);
    await s.provision();
    expect(s.deletions()).toHaveLength(1);
    expect(s.records()).toEqual([server.record.replace(OLD, NEW)]);
    expect((await readArtifact("plan", s.deps.paths.files.plan)).deployment.url).toBeUndefined();
  });

  it("knows that domain when the run before was cut off once its records were written", async () => {
    const s = await project();
    await s.at(OLD);
    const { client } = s.managed;
    const write = client.createZoneRecords.bind(client);
    client.createZoneRecords = async (...records) => {
      await write(...records);
      throw new Error("the connection was lost");
    };
    await expect(s.provision()).rejects.toThrow();
    expect(s.records()).toEqual([server.record]);

    client.createZoneRecords = write;
    await s.at(NEW);
    await s.provision();
    expect(s.deletions()).toHaveLength(1);
    expect(s.records()).toEqual([server.record.replace(OLD, NEW)]);
  });

  it.each([
    ["another domain", NEW],
    ["none", undefined],
  ])("destroy removes its record when the plan has %s by then", async (_, domain) => {
    const s = await project();
    await s.at(OLD);
    await s.provision();
    // Neither another app's record at the plan's domain nor one that isn't OpsCrew's goes.
    s.fake.addRecord(s.zone, {
      type: "A",
      name: NEW,
      content: "198.51.100.7",
      comment: OPSCREW_MANAGED_COMMENT,
    });
    s.fake.addRecord(s.zone, { type: "TXT", name: OLD, content: '"mine"', comment: "" });
    await s.at(domain);
    await s.destroy();
    expect(s.deletions()).toHaveLength(1);
    expect(s.deletions()[0]).toMatchObject({ kind: "cloudflare-apply", allowDestroy: true });
    expect(s.records()).toEqual([`A ${NEW} 198.51.100.7`, `TXT ${OLD} "mine"`]);
  });

  it("says once what to look for when an older OpsCrew noted no domain", async () => {
    const s = await project();
    const [type = "", , content = ""] = server.record.split(" ");
    s.fake.addRecord(s.zone, { type, name: OLD, content, comment: OPSCREW_MANAGED_COMMENT });
    await s.at(NEW);
    // An older one left no note, and the fixture's own first run said nothing of this.
    await rm(join(s.deps.paths.stateDir, "managed-domain.json"));
    const before = s.deps.reporter.text().length;
    await s.provision();
    await s.provision();
    expect(s.deletions()).toEqual([]);
    const said = s.deps.reporter.text().slice(before).split("doesn't know which domain");
    expect(said).toHaveLength(2);
    expect(said[1]).toContain(content);
  });
});
