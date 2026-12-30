import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { firstAppLook, testPlan } from "@opscrew/agents/testing";
import type { RunReport } from "@opscrew/contracts";
import { RunReportSchema, resolveProjectPaths } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { type CliServices, withServices } from "../deps";
import { main } from "../program";
import { inEnvironment, withEnvironments } from "../ui/__fixtures__/environments";
import { projectContext, type TempProject } from "../ui/__fixtures__/harness";

const TO = "ana@example.com";
const VARS = "host=SMTP_HOST,port=SMTP_PORT,from=MAIL_FROM,username=SMTP_USER,password=SMTP_PASS";
const DKIM_VALUE = `v=DKIM1; k=rsa; p=${generateKeyPairSync("rsa", { modulusLength: 2048 })
  .publicKey.export({ type: "spki", format: "der" })
  .toString("base64")}`;
const DKIM_NAME = "mail._domainkey.example.com";

let project: TempProject | undefined;
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
});

/** A deployed app that is a mail server of the user's own at mail.example.com, in staging. */
function mailServerPlan(): DeployPlan {
  const base = testPlan({ deployed: true });
  return inEnvironment(
    DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, publicPorts: [{ port: 25, protocol: "tcp", purpose: "SMTP" }] },
      deploy: { ...base.deploy, strategy: "recreate" },
      dns: {
        provider: "cloudflare",
        domain: "mail.example.com",
        zone: "example.com",
        proxied: false,
      },
    }),
    "staging",
  );
}

async function setup(plan = mailServerPlan()) {
  project = await withEnvironments({ staging: plan });
  const { root, env, dir } = project;
  await firstAppLook(resolveProjectPaths(root, { env, environment: "staging" }));
  let runs = 0;
  /** Runs the command in a script; answers its exit code, everything printed and its report. */
  return async (services: CliServices, ...args: string[]) => {
    const ctx = withServices(
      projectContext(project as TempProject, { interactive: false }),
      services,
    );
    const file = path.join(dir, `report-${++runs}.json`);
    const code = await main(["node", "opscrew", "--report", file, "mail", ...args], ctx);
    const text = await readFile(file, "utf8");
    const report: RunReport = RunReportSchema.parse(JSON.parse(text));
    return { code, printed: `${ctx.output}\n${ctx.errors}`, text, report };
  };
}

/** A server whose mail test prints `answer`. */
function server(answer: string) {
  const inputs: string[] = [];
  const mailTest: CliServices["mailTest"] = {
    remote: (host) => ({
      host,
      run: async (_command, options) => {
        inputs.push(String(options?.input));
        return { exitCode: 0, stdout: answer, stderr: "" };
      },
    }),
  };
  return { inputs, services: { mailTest } };
}

describe("opscrew mail test", () => {
  const args = ["test", "--env", "staging", "--to", TO, "--tls", "starttls", "--vars", VARS];

  it("shows the plan, then sends one email with its hash; the report has the answer and no address", async () => {
    const run = await setup();
    const { inputs, services } = server('{"stage":"send","ok":true,"code":250}');
    const plan = await run(services, ...args, "--plan-only");
    expect(plan.code).toBe(0);
    expect(plan.report.status).toBe("needs-approval");
    const hash = plan.report.plans[0]?.planHash ?? "";
    expect(plan.printed).toContain(hash);
    expect(inputs).toEqual([]);
    expect(plan.report).not.toHaveProperty("mailTest");

    const sent = await run(services, ...args, "--approve", hash);
    expect(sent.code).toBe(0);
    expect(inputs).toHaveLength(1);
    expect(sent.report.status).toBe("ok");
    expect(sent.report.mailTest).toEqual({ stage: "send", ok: true, code: 250 });
    expect(sent.report.summary).toContain("The mail server took the test email (code 250).");
    for (const { printed, text } of [plan, sent]) {
      expect(printed).not.toContain(TO);
      expect(text).not.toContain(TO);
    }
  });

  it("exits 1 with the stage and the code when the mail server refuses", async () => {
    const run = await setup();
    const { services } = server('{"stage":"auth","ok":false,"code":535}');
    const hash = (await run(services, ...args, "--plan-only")).report.plans[0]?.planHash ?? "";
    const { code, printed, report } = await run(services, ...args, "--approve", hash);
    expect(code).toBe(1);
    expect(printed).toContain("stopped at auth (code 535)");
    expect(report.mailTest).toEqual({ stage: "auth", ok: false, code: 535 });
    expect(report.summary).toContain("The test stopped at auth (code 535)");
  });

  it("sends nothing without the hash, with another test's, or without --tls", async () => {
    const run = await setup();
    const { inputs, services } = server('{"stage":"send","ok":true,"code":250}');
    expect((await run(services, ...args)).code).toBe(1);
    expect((await run(services, ...args, "--yes")).code).not.toBe(0);
    const other = await run(services, ...args, "--approve", "a".repeat(64));
    expect(other.code).not.toBe(0);
    expect(other.report.failure?.code).toBe("PLAN_HASH_MISMATCH");
    expect(other.report).not.toHaveProperty("mailTest");
    expect((await run(services, ...args, "--plan-only", "--approve", "a".repeat(64))).code).toBe(2);
    const open = args.map((arg) => (arg === "starttls" ? "none" : arg));
    expect((await run(services, ...open)).code).toBe(2);
    expect(inputs).toEqual([]);
  });

  it("doesn't repeat a value given to --vars by mistake", async () => {
    const run = await setup();
    const secret = fakeSecret("generic-password");
    const wrong = args.map((arg) => (arg === VARS ? `${VARS}-${secret}` : arg));
    const { code, printed, text } = await run(server("").services, ...wrong);
    expect(code).toBe(2);
    expect(`${printed}${text}`).not.toContain(secret);
  });
});

/** The zone example.com in memory. */
function zone(records: { type: string; name: string; content: string }[] = []) {
  const all: Record<string, unknown>[] = records.map((r, index) => ({
    id: `r${index}`,
    ttl: 1,
    ...r,
  }));
  const sharedCloudflare = {
    findZone: async () => ({ id: "z1", name: "example.com", status: "active" }),
    listDnsRecords: async (_zone: string, filter: { name?: string } = {}) =>
      all.filter((r) => filter.name === undefined || r.name === filter.name),
    createZoneRecords: async (_zone: string, posts: Record<string, unknown>[]) => {
      all.push(...posts.map((post, index) => ({ id: `n${index}`, ...post })));
      return posts.map((_post, index) => `n${index}`);
    },
    deleteRecord: async (_zone: string, id: string) => {
      all.splice(
        all.findIndex((r) => r.id === id),
        1,
      );
    },
  } as unknown as NonNullable<NonNullable<CliServices["mailDns"]>["sharedCloudflare"]>;
  return { all, services: { mailDns: { sharedCloudflare } } };
}

describe("opscrew mail dns", () => {
  const args = ["dns", "--env", "staging", "--dkim", `mail=${DKIM_VALUE}`];

  it("shows the record, then writes it with the plan's hash", async () => {
    const run = await setup();
    const { all, services } = zone();
    const plan = await run(services, ...args, "--plan-only");
    expect(plan.code).toBe(0);
    expect(plan.printed).toContain(DKIM_NAME);
    expect(plan.report.status).toBe("needs-approval");
    expect(plan.report.plans).toHaveLength(1);
    expect(all).toEqual([]);
    const done = await run(services, ...args, "--approve", plan.report.plans[0]?.planHash ?? "");
    expect(done.code).toBe(0);
    expect(all).toHaveLength(1);
    expect(done.report.changes).toEqual([`Set the DNS record ${DKIM_NAME}`]);
  });

  it("replaces someone else's record only with its name in --confirm", async () => {
    const run = await setup();
    const old = '"v=DKIM1; p=old"';
    const { all, services } = zone([{ type: "TXT", name: DKIM_NAME, content: old }]);
    const plan = await run(services, ...args, "--plan-only");
    expect(plan.report.plans[0]).toMatchObject({ confirmPhrase: `DKIM ${DKIM_NAME}` });
    const approve = ["--approve", plan.report.plans[0]?.planHash ?? ""];
    expect(plan.printed).toContain(`--confirm DKIM --confirm ${DKIM_NAME}`);
    expect((await run(services, ...args, ...approve)).code).toBe(1);
    expect((await run(services, ...args, ...approve, "--confirm", "example.com")).code).toBe(1);
    expect(all.map((r) => r.content)).toEqual([old]);
    const confirmed = ["--confirm", "DKIM", "--confirm", DKIM_NAME];
    expect((await run(services, ...args, ...approve, ...confirmed)).code).toBe(0);
    expect(all).toHaveLength(1);
    expect(all[0]?.content).toContain(DKIM_VALUE.slice(0, 60));
  });

  it("takes one record at a time and only a real policy, and refuses another plan's hash", async () => {
    const run = await setup();
    const { all, services } = zone();
    expect((await run(services, ...args, "--dmarc", "none")).code).toBe(2);
    expect((await run(services, "dns", "--env", "staging")).code).toBe(2);
    expect((await run(services, "dns", "--env", "staging", "--dmarc", "block")).code).toBe(2);
    const other = await run(services, ...args, "--approve", "a".repeat(64));
    expect(other.report.failure?.code).toBe("PLAN_HASH_MISMATCH");
    expect(all).toEqual([]);
  });
});
