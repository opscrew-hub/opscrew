/**
 * Another domain for an app on a cloud's own server (#607), which has no validation records that
 * name the one before: two whole runs of `opscrew provision`, where the first leaves what the second
 * needs to know.
 */
import { OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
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
    const at = async (domain: string) => {
      const plan: DeployPlan = await readArtifact("plan", file);
      const dns = { ...plan.dns, provider: "cloudflare" as const, domain, zone: "example.com" };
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
    const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
    const deletions = () => requests.filter(({ title }) => title.startsWith("Delete the"));
    return { ...cf, deps, at, provision, deletions };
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

  it("says once what to look for when an older OpsCrew noted no domain", async () => {
    const s = await project();
    const [type = "", , content = ""] = server.record.split(" ");
    s.fake.addRecord(s.zone, { type, name: OLD, content, comment: OPSCREW_MANAGED_COMMENT });
    await s.at(NEW);
    // The fixture made the app without `opscrew provision`, which is what notes the domain.
    const before = s.deps.reporter.text().length;
    await s.provision();
    await s.provision();
    expect(s.deletions()).toEqual([]);
    const said = s.deps.reporter.text().slice(before).split("doesn't know which domain");
    expect(said).toHaveLength(2);
    expect(said[1]).toContain(content);
  });
});
