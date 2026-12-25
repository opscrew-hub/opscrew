import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import {
  forbiddenFetch,
  managedCloudProject,
  ScriptedRunner,
  writeManagedState,
} from "@opscrew/agents/testing";
import { materializeFixture } from "@opscrew/core/testing";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { createOpscrewMcpServer } from "../server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** The repository folder of the most recent {@link connect}. */
let lastRoot = "";

async function connect(env: Record<string, string> = {}, runner = new ScriptedRunner()) {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-mcp-design-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, "repo");
  lastRoot = root;
  await mkdir(root, { recursive: true });
  await writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name: "shop", dependencies: { express: "^5.0.0" } }),
  );
  const server = createOpscrewMcpServer({
    version: "0.0.0-test",
    env: { OPSCREW_HOME: path.join(dir, "home"), ...env },
    fetch: forbiddenFetch,
    runner,
    cwd: root,
  });
  const client = new Client({ name: "opscrew-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  return async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;
}

function textOf(result: CallToolResult): string {
  return result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
}

const ANSWERS = {
  expectedMonthlyUsers: "<1k",
  region: "eu-central",
  uptime: "best-effort",
  dataCriticality: "none",
};

async function optionsText(
  answers: Record<string, unknown>,
  env: Record<string, string> = {},
): Promise<string> {
  const call = await connect(env);
  const saved = await call("opscrew_save_requirements", { answers });
  expect(saved.isError).toBeFalsy();
  const result = await call("opscrew_design_options");
  expect(result.isError).toBeFalsy();
  return textOf(result).split("\n")[0] ?? "";
}

describe("the design tools show the components", () => {
  it("names each component with its licence, its memory and its share of the server's price", async () => {
    const call = await connect();
    await writeFile(
      path.join(lastRoot, "package.json"),
      JSON.stringify({ name: "shop", dependencies: { express: "^5.0.0", mysql2: "^3.11.0" } }),
    );
    const saved = await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, budgetMonthly: "20 EUR", provider: "hetzner" },
    });
    expect(saved.isError).toBeFalsy();
    const options = await call("opscrew_design_options");
    expect(options.isError).toBeFalsy();
    const text = textOf(options);
    expect(text).toContain("What runs next to the app:");
    expect(text).toMatch(/- MySQL 8\.4 \(mysql, 512 MB\): /);
    expect(text).toContain("- MySQL is under the GPL 2.0");
    expect(text).toMatch(/Memory limits: the app 512 MB \(€\d+\.\d\d\/month\), mysql 512 MB \(€/);
    const id = (options.structuredContent as { recommendedId: string }).recommendedId;

    const selected = await call("opscrew_select_design", { optionId: id });
    expect(selected.isError).toBeFalsy();
    const chosen = textOf(selected);
    expect(chosen).toMatch(/MySQL 8\.4 \(mysql, 512 MB\): /);
    expect(chosen).toContain("MySQL is under the GPL 2.0");
    expect(chosen).toMatch(/Memory limits: the app 512 MB \(€\d+\.\d\d\/month\), mysql 512 MB \(€/);
  });
});

describe("the design tools on another Git host than GitHub (#594)", () => {
  const gitAt = (origin: string) =>
    new ScriptedRunner((_command, args) =>
      args.includes("get-url")
        ? { exitCode: 0, stdout: `${origin}\n`, stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "" },
    );
  const planFile = () => path.join(lastRoot, "opscrew", "plan.yaml");
  type Data = { recommendedId: string };

  it("writes the host's own CI", async () => {
    const call = await connect({}, gitAt("https://gitlab.com/acme/shop.git"));
    await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, budgetMonthly: "20 EUR", provider: "hetzner" },
    });
    const { recommendedId } = (await call("opscrew_design_options")).structuredContent as Data;
    const selected = await call("opscrew_select_design", { optionId: recommendedId });
    expect(selected.isError).toBeFalsy();
    expect((await readArtifact("plan", planFile())).cicd).toMatchObject({
      provider: "gitlab-ci",
      registry: "gitlab-registry",
      workflowPath: ".gitlab-ci.yml",
    });
  });

  it("takes Azure DevOps' registry through set, and only the plan's cicd fields", async () => {
    const call = await connect({}, gitAt("https://dev.azure.com/acme/Shop/_git/web"));
    await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, budgetMonthly: "20 EUR", provider: "hetzner" },
    });
    const { recommendedId } = (await call("opscrew_design_options")).structuredContent as Data;
    const missing = await call("opscrew_select_design", { optionId: recommendedId });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("cicd.registryHost");
    const other = await call("opscrew_select_design", {
      optionId: recommendedId,
      set: ["build.phpRuntime=php-fpm"],
    });
    expect(other.isError).toBe(true);
    const selected = await call("opscrew_select_design", {
      optionId: recommendedId,
      set: ["cicd.registryHost=acmeshop.azurecr.io"],
    });
    expect(selected.isError).toBeFalsy();
    expect((await readArtifact("plan", planFile())).cicd).toMatchObject({
      provider: "azure-pipelines",
      registryHost: "acmeshop.azurecr.io",
    });
  });
});

describe("opscrew_design_options for a saved plan", () => {
  it.each([
    ["hetzner", "hetzner-single-"],
    ["localhost", "localhost"],
  ])("returns the recorded option as the current one on %s (feature 098)", async (provider, id) => {
    const call = await connect();
    await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, budgetMonthly: "20 EUR", provider },
    });
    type Data = { options: { id: string }[]; recommendedId: string; currentId?: string };
    const before = await call("opscrew_design_options");
    const { options, currentId } = before.structuredContent as Data;
    expect(currentId).toBeUndefined();
    expect(textOf(before)).not.toContain("The saved plan uses");
    const last = options.at(-1)?.id as string;
    expect(last).toContain(id);

    expect((await call("opscrew_select_design", { optionId: last })).isError).toBeFalsy();
    const after = await call("opscrew_design_options");
    expect((after.structuredContent as Data).currentId).toBe(last);
    expect(textOf(after)).toContain(`The saved plan uses ${last} now`);
  });
});

describe("opscrew_design_options for ordered servers", () => {
  it("shows the ordered VPS price, disk and budget result in text and structured data", async () => {
    const call = await connect();
    const saved = await call("opscrew_save_requirements", {
      answers: {
        ...ANSWERS,
        provider: "ovhcloudvps",
        budgetMonthly: "5 EUR",
        "server.key": "agent",
        "server.serve": "dns-only",
      },
    });
    expect(saved.isError, textOf(saved)).toBeFalsy();
    // The declared app needs the 12 GB VPS, above the smaller 4 GB and 8 GB offers.
    await writeFile(
      path.join(lastRoot, "opscrew", "declared.yaml"),
      "schemaVersion: 1\napp:\n  port: 3000\n  memoryMb: 10240\n",
    );
    const result = await call("opscrew_design_options");
    const text = textOf(result);
    expect(result.isError, text).toBeFalsy();
    expect(text).toMatch(/€12\.24\/month, .*; over budget/);
    expect(text).toContain("100 GB disk");
    expect(text).not.toMatch(/no server price|free disk/);
    expect(text).toMatch(/Cost: .*€12\.24/);
    expect(text).toContain("None of the options fits the budget.");
    expect(result.structuredContent).toMatchObject({
      fitsBudget: false,
      options: [
        {
          target: { provider: "own", serverType: "vps-2027-model3" },
          cost: {
            monthly: { amount: 12.24, currency: "EUR" },
            breakdown: [{ billing: "monthly" }],
          },
          fitsBudget: false,
        },
      ],
    });
  });
});

describe("opscrew_design_options tax wording", () => {
  it("says tax, not VAT, for DigitalOcean's USD prices", async () => {
    const heading = await optionsText({
      ...ANSWERS,
      budgetMonthly: "20 USD",
      provider: "digitalocean",
    });
    expect(heading).toContain("DigitalOcean");
    expect(heading).toContain("excl. tax");
    expect(heading).not.toContain("VAT");
  });

  it("refuses a Portainer target plainly until the interview recorded which Portainer", async () => {
    const call = await connect();
    const saved = await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, budgetMonthly: "10 EUR", provider: "hetzner" },
    });
    expect(saved.isError).toBeFalsy();
    const file = path.join(lastRoot, "opscrew", "requirements.yaml");
    const requirements = await readArtifact("requirements", file);
    await writeArtifact("requirements", file, { ...requirements, provider: "portainer" });
    const result = await call("opscrew_design_options");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(
      "opscrew/requirements.yaml says the app runs in your existing Portainer, but OpsCrew does not know which Portainer and environment on this computer.",
    );
    expect(textOf(result)).toContain(
      "Run `opscrew interview` and answer the questions about your Portainer, then run `opscrew design` again.",
    );
  });

  it("keeps VAT for Hetzner's EUR prices", async () => {
    const heading = await optionsText({ ...ANSWERS, budgetMonthly: "10 EUR", provider: "hetzner" });
    expect(heading).toContain("Hetzner Cloud");
    expect(heading).toContain("excl. VAT");
  });

  it("names the dated price list of a provider without a price API, its credentials set", async () => {
    const credentials = {
      CNTB_OAUTH2_CLIENT_ID: "opscrew",
      CNTB_OAUTH2_CLIENT_SECRET: "client",
      CNTB_OAUTH2_USER: "me",
      CNTB_OAUTH2_PASS: "password",
    };
    const heading = await optionsText(
      { ...ANSWERS, budgetMonthly: "10 EUR", provider: "contabo" },
      credentials,
    );
    expect(heading).toContain("Deployment options on Contabo");
    expect(heading).toContain("prices from a dated price list; estimates");
  });
});

describe("the design tools for AWS, Azure and Google Cloud (#540)", () => {
  it.each([
    ["aws", "AWS"],
    ["azure", "Azure"],
    ["gcp", "Google Cloud"],
  ] as const)("offers %s with its price, naming no server", async (provider, name) => {
    // Registers the cloud's package, as the CLI's bundle does.
    await managedCloudProject(provider);
    const call = await connect();
    const saved = await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, budgetMonthly: "$80", provider },
    });
    expect(textOf(saved)).toContain(`Cloud provider: ${name}`);
    const result = await call("opscrew_design_options");
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(textOf(result)).toContain(`Deployment options on ${name} (budget `);
    expect(textOf(result)).not.toContain("Server:");
    const selected = await call("opscrew_select_design", { optionId: `${provider}-balanced` });
    expect(selected.isError, textOf(selected)).toBeFalsy();
    const plan = await readArtifact("plan", path.join(lastRoot, "opscrew", "plan.yaml"));
    expect(plan.target.provider).toBe(provider);
  });
});

describe("the design tools for an app that is deployed on Azure (#540)", () => {
  it("say what another option moves, and which processes won't run", async () => {
    await managedCloudProject("azure");
    const call = await connect();
    await writeFile(path.join(lastRoot, "Procfile"), "web: node index.js\nmailer: node mail.js\n");
    const saved = await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, budgetMonthly: "$80", provider: "azure" },
    });
    expect(saved.isError, textOf(saved)).toBeFalsy();
    await call("opscrew_select_design", { optionId: "azure-balanced" });
    const plan = await readArtifact("plan", path.join(lastRoot, "opscrew", "plan.yaml"));
    // biome-ignore lint/suspicious/noExplicitAny: only the root counts.
    await writeManagedState({ paths: { root: lastRoot } } as any, plan);
    // It recommends lean for these answers, and moves nothing until the user chooses it.
    const offered = await call("opscrew_design_options");
    const chosen = await call("opscrew_select_design", { optionId: "azure-lean" });
    for (const result of [offered, chosen]) {
      expect(result.isError, textOf(result)).toBeFalsy();
    }
    // Where it is, nothing runs the worker; lean has a server, which does.
    expect(textOf(offered)).toMatch(/mailer.*won't run/);
    expect(textOf(chosen)).not.toContain("won't run");
    const moves = /azure-lean .*from container-apps to vm-compose.*another address/;
    expect(textOf(offered)).not.toMatch(moves);
    expect(textOf(chosen)).toMatch(moves);
  });
});

describe("opscrew_design_options on the user's computer", () => {
  it("offers this computer without a server price or sizes", async () => {
    const call = await connect();
    const saved = await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, budgetMonthly: "10 EUR", provider: "localhost" },
    });
    expect(saved.isError, textOf(saved)).toBeFalsy();
    expect(textOf(saved)).toContain("- Where it runs: This computer");
    const result = await call("opscrew_design_options");
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(textOf(result)).toContain("Deployment on This computer (no server price");
    expect(textOf(result)).not.toContain("Server:");
  });
});

describe("opscrew_design_options for a site with no server", () => {
  it("offers Cloudflare's hosting with its price and no server sizes", async () => {
    const call = await connect();
    await materializeFixture(
      fileURLToPath(new URL("../../../../examples/static-vite/", import.meta.url)),
      lastRoot,
    );
    const saved = await call("opscrew_save_requirements", {
      answers: {
        ...ANSWERS,
        budgetMonthly: "5 USD",
        provider: "cloudflare-workers",
        domain: "docs.example.com",
        dnsProvider: "cloudflare",
      },
    });
    expect(saved.isError, textOf(saved)).toBeFalsy();
    const result = await call("opscrew_design_options");
    expect(result.isError, textOf(result)).toBeFalsy();
    const text = textOf(result);
    expect(text).toContain("Deployment on Cloudflare (no server) (budget $5.00/month");
    expect(text).toContain("(id: cloudflare-workers)");
    expect(text).toContain("call opscrew_select_design with the option id (cloudflare-workers)");
    expect(text).not.toContain("Server:");
  });
});

describe("opscrew_design_options and opscrew_select_design with environment", () => {
  it("allows bootstrapping prod or staging before any plan exists, while rejecting invalid names", async () => {
    const call = await connect();
    const saved = await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, budgetMonthly: "10 EUR", provider: "hetzner" },
    });
    expect(saved.isError, textOf(saved)).toBeFalsy();

    for (const invalid of ["../bad", "UPPER"]) {
      const bad = await call("opscrew_design_options", { environment: invalid });
      expect(bad.isError).toBe(true);
      expect(textOf(bad)).toContain("is not valid");
    }

    const stagingOptions = await call("opscrew_design_options", { environment: "staging" });
    expect(stagingOptions.isError, textOf(stagingOptions)).toBeFalsy();
    const recommendedId = (stagingOptions.structuredContent as { recommendedId: string })
      .recommendedId;

    const selected = await call("opscrew_select_design", {
      environment: "staging",
      optionId: recommendedId,
    });
    expect(selected.isError, textOf(selected)).toBeFalsy();
    const stagingPlan = await readArtifact(
      "plan",
      path.join(lastRoot, "opscrew", "environments", "staging", "plan.yaml"),
    );
    expect(stagingPlan.environment?.name).toBe("staging");
    expect(stagingPlan.app.name).toMatch(/-staging$/);

    // Bootstrapping prod later also works.
    const prodSelected = await call("opscrew_select_design", {
      environment: "prod",
      optionId: recommendedId,
    });
    expect(prodSelected.isError, textOf(prodSelected)).toBeFalsy();
    const prodPlan = await readArtifact("plan", path.join(lastRoot, "opscrew", "plan.yaml"));
    expect(prodPlan.environment?.name).toBeUndefined();
    expect(stagingPlan.app.name).toBe(`${prodPlan.app.name}-staging`);
  });
});

describe("opscrew_select_design for a mail server (103)", () => {
  it("sends the agent to provision, never to the code changes", async () => {
    const call = await connect();
    await mkdir(path.join(lastRoot, "opscrew"), { recursive: true });
    await writeFile(
      path.join(lastRoot, "opscrew", "declared.yaml"),
      [
        "schemaVersion: 1",
        "mailServer:",
        "  runtime: mailcow",
        "  hostname: mail.example.com",
        "  domain: example.com",
        "  timezone: Europe/Berlin",
        "",
      ].join("\n"),
    );
    const saved = await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, budgetMonthly: "30 EUR", provider: "hetzner" },
    });
    expect(saved.isError, textOf(saved)).toBeFalsy();
    const options = await call("opscrew_design_options");
    expect(options.isError, textOf(options)).toBeFalsy();
    const { recommendedId } = options.structuredContent as { recommendedId: string };
    const selected = await call("opscrew_select_design", { optionId: recommendedId });
    const text = textOf(selected);
    expect(selected.isError, text).toBeFalsy();
    expect(text).not.toContain("opscrew-adapt");
    expect(text).toContain("Next: ");
    expect(text).toContain("opscrew_plan");
  });
});
