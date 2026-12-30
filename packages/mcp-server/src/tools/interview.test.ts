import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { readOwnServer } from "@opscrew/agents";
import {
  forbiddenFetch,
  ScriptedRunner,
  sharedServerProject,
  testPlan,
} from "@opscrew/agents/testing";
import type { CommandRunner, FetchLike } from "@opscrew/contracts";
import { resolveProjectPaths } from "@opscrew/core";
import { fakeSecret, materializeFixture } from "@opscrew/core/testing";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { createOpscrewMcpServer } from "../server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** The repository's `examples/static-vite`, a static site. */
const STATIC_SITE = fileURLToPath(new URL("../../../../examples/static-vite/", import.meta.url));

async function connect(
  env: Record<string, string>,
  io: { fetch?: FetchLike; runner?: CommandRunner; example?: string } = {},
) {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-mcp-interview-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, "repo");
  await mkdir(root, { recursive: true });
  if (io.example === undefined) {
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "shop", dependencies: { express: "^5.0.0" } }),
    );
  } else {
    await materializeFixture(io.example, root);
  }
  const server = createOpscrewMcpServer({
    version: "0.0.0-test",
    env: { OPSCREW_HOME: path.join(dir, "home"), ...env },
    fetch: io.fetch ?? forbiddenFetch,
    runner: io.runner ?? new ScriptedRunner(),
    cwd: root,
  });
  const client = new Client({ name: "opscrew-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;
  return { call, root, client };
}

async function questions(env: Record<string, string>) {
  const { call } = await connect(env);
  const result = await call("opscrew_interview_questions");
  const data = result.structuredContent as {
    questions: { id: string; default?: unknown }[];
    inferred: Record<string, unknown>;
  };
  return { result, data };
}

describe("opscrew_interview_questions provider default", () => {
  it("defaults to DigitalOcean when only DIGITALOCEAN_TOKEN is set", async () => {
    const token = fakeSecret("digitalocean-token");
    const { result, data } = await questions({ DIGITALOCEAN_TOKEN: token });
    expect(data.questions.find((q) => q.id === "provider")?.default).toBe("digitalocean");
    expect(data.inferred.provider).toBe("digitalocean");
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it("defaults to Hetzner when no provider token is set", async () => {
    const { data } = await questions({});
    expect(data.questions.find((q) => q.id === "provider")?.default).toBe("hetzner");
    expect(data.inferred.provider).toBe("hetzner");
  });
});

describe("AWS, Azure and Google Cloud in opscrew_interview_questions (#540)", () => {
  it("are offered with nothing to install, and never as the default", async () => {
    const { data } = await questions({});
    const provider = data.questions.find((q) => q.id === "provider") as {
      default?: unknown;
      options?: { value: string; hint?: string }[];
    };
    for (const id of ["aws", "azure", "gcp"]) {
      const option = provider.options?.find(({ value }) => value === id);
      expect(option, id).toBeDefined();
      expect(option?.hint ?? "").not.toContain("plugin");
      expect(provider.default).not.toBe(id);
    }
  });
});

const ANSWERS = {
  expectedMonthlyUsers: "<1k",
  budgetMonthly: "10 EUR",
  region: "eu-central",
  uptime: "best-effort",
  dataCriticality: "none",
};

function textOf(result: CallToolResult): string {
  return result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
}

describe("opscrew_interview_questions signing and deploy-tags defaults", () => {
  it("are asked only for a repository on GitHub", async () => {
    const ids = async (origin: string) => {
      const runner = new ScriptedRunner((_command, args) => ({
        exitCode: 0,
        stdout: args.includes("get-url") ? `${origin}\n` : "true\n",
        stderr: "",
      }));
      const { call } = await connect({}, { runner });
      const result = await call("opscrew_interview_questions", { advanced: true });
      expect(result.isError, textOf(result)).toBeFalsy();
      const data = result.structuredContent as { questions: { id: string }[] };
      return data.questions.map((q) => q.id);
    };
    expect(await ids("https://github.com/acme/shop.git")).toEqual(
      expect.arrayContaining(["signImages", "deployTags"]),
    );
    const codeberg = await ids("https://codeberg.org/acme/shop.git");
    expect(codeberg).toContain("uptime");
    expect(codeberg).not.toContain("signImages");
    expect(codeberg).not.toContain("deployTags");
  });

  it("come from plan.yaml when it exists, so a rerun keeps the user's settings there", async () => {
    const { call, root } = await connect({});
    const saved = await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, provider: "hetzner" },
    });
    expect(saved.isError).toBeFalsy();
    const defaults = async () => {
      const result = await call("opscrew_interview_questions", { advanced: true });
      const data = result.structuredContent as { questions: { id: string; default?: unknown }[] };
      return Object.fromEntries(data.questions.map((q) => [q.id, q.default]));
    };
    expect(await defaults()).toMatchObject({ signImages: false, deployTags: "off" });

    // Design wrote the plan after the answers; the user then turned both on in plan.yaml.
    const { files } = resolveProjectPaths(root, { env: {} });
    const { answeredAt } = await readArtifact("requirements", files.requirements);
    const minutesAfter = (minutes: number) =>
      new Date(Date.parse(answeredAt) + minutes * 60_000).toISOString();
    const plan = testPlan();
    const edited = {
      ...plan,
      updatedAt: minutesAfter(1),
      supplyChain: { sign: true },
      cicd: { ...plan.cicd, deployTags: { enabled: true, release: true } },
    };
    await writeArtifact("plan", files.plan, edited);
    expect(await defaults()).toMatchObject({ signImages: true, deployTags: "tag-and-release" });
    // Answers newer than the plan win, as at the next design.
    await writeArtifact("plan", files.plan, { ...edited, updatedAt: minutesAfter(-1) });
    expect(await defaults()).toMatchObject({ signImages: false, deployTags: "off" });
  });
});

describe("the interview tools and the app's components", () => {
  it("ask for a worker's command no convention gives, and save the flat answer", async () => {
    const { call, root } = await connect({});
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "shop", dependencies: { express: "^5.0.0", bullmq: "^5.0.0" } }),
    );
    const listed = await call("opscrew_interview_questions");
    const data = listed.structuredContent as { componentQuestions: { id: string }[] };
    expect(data.componentQuestions.map((q) => q.id)).toEqual(["workerCommands.bullmq"]);
    expect(textOf(listed)).toContain(
      "Which command starts the worker bullmq? (answer id: workerCommands.bullmq)",
    );
    const saved = await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, "workerCommands.bullmq": "node dist/worker.js" },
    });
    expect(saved.isError).toBeFalsy();
    const { files } = resolveProjectPaths(root, { env: {} });
    const requirements = await readArtifact("requirements", files.requirements);
    expect(requirements.workerCommands).toEqual({ bullmq: "node dist/worker.js" });
  });

  it("ask to keep the app's storage or create a bucket, and save Garage chosen on Hetzner", async () => {
    const { call, root } = await connect({});
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "shop",
        dependencies: { express: "^5.0.0", "@aws-sdk/client-s3": "^3" },
      }),
    );
    const listed = await call("opscrew_interview_questions");
    const data = listed.structuredContent as { componentQuestions: { id: string }[] };
    expect(data.componentQuestions.map((q) => q.id)).toEqual([
      "keepExternalServices.s3",
      "objectStorage",
    ]);
    const text = textOf(listed);
    expect(text).toContain(
      "Keep the storage the app uses now for its files? (answer id: keepExternalServices.s3)",
    );
    // What no answer means differs on AWS, and the consequence of `false` is named.
    expect(text).toMatch(/On AWS and Google Cloud.*new app.*bucket/);
    expect(text).toMatch(/empty.*copy/);
    // Before the target is known, every storage with where it is offered.
    expect(text).toContain(
      "garage = Garage on your server $0.00/month plus 64 MB of the server's memory, with the files on that server only (on the app's server: on a cloud server only if you choose it)",
    );
    const saved = await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, "keepExternalServices.s3": false, objectStorage: "garage" },
    });
    expect(saved.isError).toBeFalsy();
    expect(textOf(saved)).toContain("- Object storage: a new bucket in Garage on your server");
    const { files } = resolveProjectPaths(root, { env: {} });
    const requirements = await readArtifact("requirements", files.requirements);
    expect(requirements.keepExternalServices).toEqual({ s3: false });
    expect(requirements.objectStorage).toBe("garage");
    // Asked again, the provider may change in the same answers: still every storage, and the
    // earlier choice as the default.
    const again = await call("opscrew_interview_questions");
    const where = (
      again.structuredContent as {
        componentQuestions: { id: string; options?: unknown[]; default?: unknown }[];
      }
    ).componentQuestions.find((q) => q.id === "objectStorage");
    expect(where?.options).toHaveLength(5);
    expect(where?.default).toBe("garage");
  });
});

describe("opscrew_save_requirements answer names", () => {
  it("takes names a model wrapped in quotes as the names the questions list (#142)", async () => {
    const { call, root } = await connect({});
    const saved = await call("opscrew_save_requirements", {
      answers: {
        '"expectedMonthlyUsers"': "<1k",
        "'budgetMonthly'": "10 EUR",
        " region ": "eu-central",
        "`uptime`": "best-effort",
        dataCriticality: "none",
        '"provider"': "hetzner",
      },
    });
    expect(saved.isError).toBeFalsy();
    const { files } = resolveProjectPaths(root, { env: {} });
    const requirements = await readArtifact("requirements", files.requirements);
    expect(requirements).toMatchObject({ provider: "hetzner", region: "eu-central" });
  });

  it("refuses a name given twice, once quoted, naming both", async () => {
    const { call } = await connect({});
    const saved = await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, region: "eu-central", '"region"': "us-east" },
    });
    expect(saved.isError).toBe(true);
    expect(textOf(saved)).toContain(
      'The answer region is given twice, as "region" and "\\"region\\"".',
    );
  });
});

describe("opscrew_save_requirements provider summary", () => {
  it("reports DigitalOcean when no provider is given and only DIGITALOCEAN_TOKEN is set", async () => {
    const token = fakeSecret("digitalocean-token");
    const { call } = await connect({ DIGITALOCEAN_TOKEN: token });
    const saved = await call("opscrew_save_requirements", { answers: ANSWERS });
    expect(saved.isError).toBeFalsy();
    expect(textOf(saved)).toContain("- Cloud provider: DigitalOcean");
    expect(JSON.stringify(saved)).not.toContain(token);
  });

  it("reports Hetzner Cloud when the provider answer is hetzner", async () => {
    const { call } = await connect({ DIGITALOCEAN_TOKEN: fakeSecret("digitalocean-token") });
    const saved = await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, provider: "hetzner" },
    });
    expect(saved.isError).toBeFalsy();
    expect(textOf(saved)).toContain("- Cloud provider: Hetzner Cloud");
  });

  it("reports this computer when the provider answer is localhost", async () => {
    const { call } = await connect({});
    const saved = await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, provider: "localhost" },
    });
    expect(saved.isError, textOf(saved)).toBeFalsy();
    expect(textOf(saved)).toContain("- Where it runs: This computer");
    expect(textOf(saved)).not.toContain("Cloud provider");
  });
});

describe("the interview tools and the server-less targets", () => {
  it("offer Cloudflare's hosting and GitHub Pages for a static site, and list every target", async () => {
    const { call } = await connect({}, { example: STATIC_SITE });
    const result = await call("opscrew_interview_questions");
    const data = result.structuredContent as {
      questions: { id: string; options?: { value: string }[] }[];
    };
    const offered = data.questions.find((q) => q.id === "provider")?.options?.map((o) => o.value);
    expect(offered).toEqual(expect.arrayContaining(["cloudflare-workers", "github-pages"]));

    // Every target is named in the provider answer's help, which comes with the questions.
    const help = textOf(result)
      .split("\n")
      .find((line) => line.includes("Answer: Where the app runs"));
    for (const target of ["localhost", "cloudflare-workers", "github-pages", "portainer", "own"]) {
      expect(help).toContain(`"${target}"`);
    }
  });

  it.each([
    ["cloudflare-workers", "Cloudflare (no server)", "OPSCREW_CLOUDFLARE_DEPLOY_TOKEN"],
    ["github-pages", "GitHub Pages (no server)", "needs no deploy token"],
  ])("save %s and name its token in the next step", async (provider, name, token) => {
    const { call } = await connect({}, { example: STATIC_SITE });
    const saved = await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, provider, domain: "docs.example.com", dnsProvider: "cloudflare" },
    });
    expect(saved.isError, textOf(saved)).toBeFalsy();
    expect(textOf(saved)).toContain(`- Where it runs: ${name}`);
    expect(textOf(saved)).toContain(token);
  });
});

describe("the signing question and the repository's visibility", () => {
  /** A repository whose origin is github.com/acme/shop, a token, and GitHub's answer. */
  function onGitHub(answer: { private: boolean } | "unavailable") {
    const token = fakeSecret("github-pat");
    const urls: string[] = [];
    const fetch: FetchLike = async (input) => {
      urls.push(String(input));
      if (answer === "unavailable") return new Response("unavailable", { status: 503 });
      return Response.json({ default_branch: "main", private: answer.private });
    };
    const runner = new ScriptedRunner((_command, args) =>
      args.includes("get-url")
        ? { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "not answered in this test" },
    );
    return { token, urls, io: { fetch, runner } };
  }

  async function signingHelp(answer: { private: boolean } | "unavailable") {
    const setup = onGitHub(answer);
    const { call } = await connect({ GITHUB_TOKEN: setup.token }, setup.io);
    const result = await call("opscrew_interview_questions", { advanced: true });
    const data = result.structuredContent as { questions: { id: string; help?: string }[] };
    expect(JSON.stringify(result)).not.toContain(setup.token);
    return { help: data.questions.find((q) => q.id === "signImages")?.help ?? "", setup, call };
  }

  it("says a private repository's name becomes public, in the question and when saved", async () => {
    const { help, setup, call } = await signingHelp({ private: true });
    expect(help).toContain("Your repository is private, but once images are signed");
    expect(setup.urls).toEqual(["https://api.github.com/repos/acme/shop"]);
    const saved = await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, provider: "hetzner", signImages: true },
    });
    expect(saved.isError).toBeFalsy();
    expect(textOf(saved)).toContain("Your repository is private, but once images are signed");
    expect(JSON.stringify(saved)).not.toContain(setup.token);
  });

  it("gives no warning for a public repository", async () => {
    const { help } = await signingHelp({ private: false });
    expect(help).not.toContain("public log");
  });

  it("warns conditionally when GitHub cannot say", async () => {
    const { help } = await signingHelp("unavailable");
    expect(help).toContain("If your repository is private, its name");
  });
});

describe("opscrew_interview_questions and opscrew_save_requirements with opscrew/declared.yaml (066)", () => {
  it("lays opscrew/declared.yaml over detected facts so declared workers skip command questions and declared databases ask dataCriticality", async () => {
    const { call, root } = await connect({});
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "shop", dependencies: { express: "^5.0.0", bullmq: "^5.0.0" } }),
    );
    const { files } = resolveProjectPaths(root, { env: {} });
    await mkdir(path.dirname(files.declared), { recursive: true });
    await writeFile(
      files.declared,
      [
        "schemaVersion: 1",
        "processes:",
        "  workers:",
        "    - name: bullmq",
        "      command: node dist/worker.js",
        "services:",
        "  - kind: postgres",
        "",
      ].join("\n"),
      "utf8",
    );

    const listed = await call("opscrew_interview_questions", { advanced: true });
    expect(listed.isError, textOf(listed)).toBeFalsy();
    const data = listed.structuredContent as {
      questions: { id: string }[];
      componentQuestions: { id: string }[];
      inferred: Record<string, unknown>;
    };
    expect(data.componentQuestions.map((q) => q.id)).not.toContain("workerCommands.bullmq");
    expect(data.questions.map((q) => q.id)).toContain("dataCriticality");
    expect(data.inferred.dataCriticality).toBeUndefined();

    // Without dataCriticality, opscrew_save_requirements fills the built question's default
    // ("important" for a declared database, not "none") so essential-only MCP callers succeed.
    const { dataCriticality: _omitted, ...withoutCriticality } = ANSWERS;
    const withDefault = await call("opscrew_save_requirements", { answers: withoutCriticality });
    expect(withDefault.isError, textOf(withDefault)).toBeFalsy();
    expect((await readArtifact("requirements", files.requirements)).dataCriticality).toBe(
      "important",
    );

    // With dataCriticality answered explicitly, opscrew_save_requirements records it.
    const saved = await call("opscrew_save_requirements", {
      answers: { ...withoutCriticality, dataCriticality: "critical" },
    });
    expect(saved.isError, textOf(saved)).toBeFalsy();
    const requirements = await readArtifact("requirements", files.requirements);
    expect(requirements.dataCriticality).toBe("critical");
  });
});

describe("opscrew_interview_questions and encryption at rest (#436)", () => {
  type Shown = { id: string; default?: unknown; help?: string };
  const encryptOf = async (
    call: (name: string, args?: Record<string, unknown>) => Promise<CallToolResult>,
  ) => {
    const result = await call("opscrew_interview_questions", { advanced: true });
    const data = result.structuredContent as { questions: Shown[]; encryptQuestions: Shown[] };
    return { result, data, question: data.encryptQuestions.find((q) => q.id === "encryptData") };
  };

  it("asks it as a follow-up for a server target only, with the CLI's default and help", async () => {
    const { call } = await connect({});
    const { result, data, question } = await encryptOf(call);
    expect(question).toMatchObject({
      default: false,
      help: "After a restart the site stays down until the data is unlocked.",
    });
    // A follow-up beside the base questions, not one of them.
    expect(data.questions.some((q) => q.id === "encryptData")).toBe(false);
    const text = textOf(result);
    expect(text).toContain('or "own"), also ask this and pass it as encryptData.');
    expect(text).toContain("For any other provider, don't ask it and leave encryptData out.");
    expect(text).toContain("Encrypt the app's data at rest on the server?");
  });

  it("defaults to a saved true, and to false once a non-server target drops it", async () => {
    const { call } = await connect({});
    const onServer = await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, provider: "hetzner", encryptData: true },
    });
    expect(onServer.isError, textOf(onServer)).toBeFalsy();
    const saved = await encryptOf(call);
    expect(saved.question?.default).toBe(true);
    expect(textOf(saved.result)).toContain("The saved answer is shown as the default.");

    const elsewhere = await call("opscrew_save_requirements", {
      answers: { ...ANSWERS, provider: "localhost" },
    });
    expect(elsewhere.isError, textOf(elsewhere)).toBeFalsy();
    expect((await encryptOf(call)).question?.default).toBe(false);
  });
});

describe("opscrew_interview_questions first-run defaults, provider filtering, and advanced mode", () => {
  type Structured = {
    questions: { id: string; default?: unknown }[];
    serverQuestions: { id: string; default?: unknown }[];
    encryptQuestions: { id: string; default?: unknown }[];
    portainerQuestions: { id: string; default?: unknown }[];
  };

  it("omits first-run defaults for user-preference questions and hides advanced questions by default", async () => {
    const { call } = await connect({});
    const res = await call("opscrew_interview_questions");
    const data = res.structuredContent as Structured;
    const ids = data.questions.map((q) => q.id);

    expect(ids).toEqual([
      "expectedMonthlyUsers",
      "budgetMonthly",
      "provider",
      "region",
      "domain",
      "dnsProvider",
    ]);
    for (const pref of [
      "expectedMonthlyUsers",
      "budgetMonthly",
      "region",
      "domain",
      "dnsProvider",
    ]) {
      expect(data.questions.find((q) => q.id === pref)?.default, pref).toBeUndefined();
    }
    expect(data.encryptQuestions).toEqual([]);
    expect(data.serverQuestions.map((q) => q.id)).toEqual([
      "server.host",
      "server.user",
      "server.key",
    ]);
    const text = textOf(res);
    expect(text).toContain(
      'call opscrew_interview_questions with provider (for example provider: "own")',
    );
    expect(text).toContain("Call opscrew_interview_questions with advanced: true");
    expect(text).toContain(
      'Skipped for "own", "proxmox", "portainer", "kubernetes", "hosting", "localhost"',
    );
  });

  it("filters questions and follow-ups for provider: own in essential and advanced modes", async () => {
    const { call } = await connect({});
    const essential = await call("opscrew_interview_questions", { provider: "own" });
    const essentialData = essential.structuredContent as Structured;
    expect(essentialData.questions.map((q) => q.id)).toEqual([
      "expectedMonthlyUsers",
      "domain",
      "dnsProvider",
    ]);
    expect(essentialData.serverQuestions.map((q) => q.id)).toEqual([
      "server.host",
      "server.user",
      "server.key",
    ]);
    expect(essentialData.portainerQuestions).toEqual([]);
    expect(essentialData.encryptQuestions).toEqual([]);
    const essentialText = textOf(essential);
    expect(essentialText).toContain('Target: own (already chosen; include provider: "own"');
    expect(essentialText).not.toContain("portainer.url");
    expect(essentialText).not.toContain("hosting.hostname");

    const advanced = await call("opscrew_interview_questions", {
      provider: "own",
      advanced: true,
    });
    const advancedData = advanced.structuredContent as Structured;
    expect(advancedData.questions.map((q) => q.id)).toEqual([
      "expectedMonthlyUsers",
      "uptime",
      "domain",
      "dnsProvider",
      "signImages",
      "deployTags",
    ]);
    expect(advancedData.serverQuestions.map((q) => q.id)).toEqual(
      expect.arrayContaining([
        "server.host",
        "server.home",
        "server.port",
        "server.user",
        "server.key",
        "server.reachable",
        "server.serve",
      ]),
    );
    expect(advancedData.encryptQuestions.map((q) => q.id)).toEqual(["encryptData"]);
    expect(advancedData.portainerQuestions).toEqual([]);
  });

  it("filters questions and follow-ups for localhost, portainer, proxmox, cloudflare-workers, and hetzner", async () => {
    const { call } = await connect({}, { example: STATIC_SITE });

    const local = await call("opscrew_interview_questions", {
      provider: "localhost",
      advanced: true,
    });
    const localData = local.structuredContent as Structured;
    expect(localData.questions.map((q) => q.id)).toEqual([
      "expectedMonthlyUsers",
      "uptime",
      "signImages",
      "deployTags",
    ]);
    expect(localData.serverQuestions).toEqual([]);
    expect(localData.portainerQuestions).toEqual([]);
    expect(localData.encryptQuestions).toEqual([]);

    const portainer = await call("opscrew_interview_questions", { provider: "portainer" });
    const portainerData = portainer.structuredContent as Structured;
    expect(portainerData.questions.map((q) => q.id)).toEqual([
      "expectedMonthlyUsers",
      "domain",
      "dnsProvider",
    ]);
    expect(portainerData.serverQuestions).toEqual([]);
    expect(portainerData.portainerQuestions.length).toBeGreaterThan(0);

    const proxmox = await call("opscrew_interview_questions", { provider: "proxmox" });
    const proxmoxData = proxmox.structuredContent as Structured;
    expect(proxmoxData.questions.map((q) => q.id)).toEqual([
      "expectedMonthlyUsers",
      "domain",
      "dnsProvider",
    ]);
    expect(proxmoxData.serverQuestions).toEqual([]);
    expect(proxmoxData.portainerQuestions).toEqual([]);

    const cf = await call("opscrew_interview_questions", { provider: "cloudflare-workers" });
    const cfData = cf.structuredContent as Structured;
    expect(cfData.questions.map((q) => q.id)).toEqual([
      "expectedMonthlyUsers",
      "budgetMonthly",
      "domain",
      "dnsProvider",
    ]);
    expect(cfData.serverQuestions).toEqual([]);
    expect(cfData.portainerQuestions).toEqual([]);

    const hetzner = await call("opscrew_interview_questions", {
      provider: "hetzner",
      advanced: true,
    });
    const hetznerData = hetzner.structuredContent as Structured;
    expect(hetznerData.questions.map((q) => q.id)).toContain("region");
    expect(hetznerData.questions.map((q) => q.id)).toContain("budgetMonthly");
    expect(hetznerData.questions.map((q) => q.id)).not.toContain("provider");
    expect(hetznerData.encryptQuestions.map((q) => q.id)).toEqual(["encryptData"]);
    expect(hetznerData.serverQuestions).toEqual([]);
    expect(hetznerData.portainerQuestions).toEqual([]);

    const cfAdvanced = await call("opscrew_interview_questions", {
      provider: "cloudflare-workers",
      advanced: true,
    });
    expect((cfAdvanced.structuredContent as Structured).encryptQuestions).toEqual([]);

    const portainerAdvanced = await call("opscrew_interview_questions", {
      provider: "portainer",
      advanced: true,
    });
    expect((portainerAdvanced.structuredContent as Structured).encryptQuestions).toEqual([]);
  });

  it("rejects provider values not offered for this app (hosting without env, unoffered serverless)", async () => {
    // Express app without hosting env: neither hosting nor serverless targets are offered.
    const { call } = await connect({});

    const hosting = await call("opscrew_interview_questions", { provider: "hosting" });
    expect(hosting.isError).toBe(true);
    const hostingText = textOf(hosting);
    expect(hostingText).toContain('Provider "hosting" is not offered for this app.');
    expect(hostingText).toContain("Offered providers:");
    expect(hostingText).toContain("OPSCREW_HOSTING_");
    expect(hostingText).toContain("OPSCREW_SFTP_");

    const workers = await call("opscrew_interview_questions", {
      provider: "cloudflare-workers",
    });
    expect(workers.isError).toBe(true);
    expect(textOf(workers)).toContain('Provider "cloudflare-workers" is not offered for this app.');
    expect(textOf(workers)).toContain("Offered providers:");

    const pages = await call("opscrew_interview_questions", { provider: "github-pages" });
    expect(pages.isError).toBe(true);
    expect(textOf(pages)).toContain('Provider "github-pages" is not offered for this app.');

    // Hosting IS offered when SFTP env vars are set, and filters out region/budget/other follow-ups.
    const withHosting = await connect({
      OPSCREW_SFTP_HOST: "sftp.example.com",
      OPSCREW_SFTP_USER: "acct",
      OPSCREW_SFTP_KEY: "/home/user/.ssh/id_ed25519",
    });
    const offeredHosting = await withHosting.call("opscrew_interview_questions", {
      provider: "hosting",
    });
    expect(offeredHosting.isError, textOf(offeredHosting)).toBeFalsy();
    const offeredData = offeredHosting.structuredContent as Structured;
    expect(offeredData.questions.map((q) => q.id)).toEqual([
      "expectedMonthlyUsers",
      "domain",
      "dnsProvider",
    ]);
    expect(offeredData.serverQuestions).toEqual([]);
    expect(offeredData.portainerQuestions).toEqual([]);
    expect(textOf(offeredHosting)).toContain("hosting.hostname");
  });

  it("preserves previous shared server when opscrew_save_requirements re-runs without server.* answers", async () => {
    const shared = await sharedServerProject();
    cleanups.push(() => rm(shared.ref.root, { recursive: true, force: true }));
    await writeFile(
      path.join(shared.deps.paths.root, "package.json"),
      JSON.stringify({ name: "inventory", dependencies: { express: "^5.0.0" } }),
    );
    const server = createOpscrewMcpServer({
      version: "0.0.0-test",
      env: shared.deps.env,
      fetch: forbiddenFetch,
      runner: new ScriptedRunner(),
      cwd: shared.deps.paths.root,
    });
    const client = new Client({ name: "opscrew-test", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });
    const saved = (await client.callTool({
      name: "opscrew_save_requirements",
      arguments: {
        answers: {
          provider: "own",
          expectedMonthlyUsers: "1k-10k",
          domain: "inventory.example.com",
          dnsProvider: "cloudflare",
        },
      },
    })) as CallToolResult;
    expect(saved.isError, textOf(saved)).toBeFalsy();
    const recorded = await readOwnServer(shared.deps.paths);
    expect(recorded?.shares).toEqual(shared.ref);
    const requirements = await readArtifact("requirements", shared.deps.paths.files.requirements);
    expect(requirements).toMatchObject({
      provider: "own",
      expectedMonthlyUsers: "1k-10k",
      budgetMonthly: { amount: 0, currency: "EUR" },
      uptime: "standard",
      dataCriticality: "none",
    });
  });

  it("lets opscrew_save_requirements succeed with essential-only answers and preserves previous advanced values on re-run", async () => {
    const { call, root } = await connect({});
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "shop", dependencies: { express: "^5.0.0", pg: "^8.0.0" } }),
    );
    const { files } = resolveProjectPaths(root, { env: {} });

    // First run with essential own-server answers only (no region, budgetMonthly, uptime, dataCriticality).
    const first = await call("opscrew_save_requirements", {
      answers: {
        provider: "own",
        expectedMonthlyUsers: "<1k",
        "server.host": "203.0.113.10",
        "server.user": "root",
        "server.key": "agent",
      },
    });
    expect(first.isError, textOf(first)).toBeFalsy();
    expect(textOf(first)).not.toContain("- Budget:");
    const firstReqs = await readArtifact("requirements", files.requirements);
    expect(firstReqs).toMatchObject({
      provider: "own",
      expectedMonthlyUsers: "<1k",
      budgetMonthly: { amount: 0, currency: "EUR" },
      uptime: "standard",
      dataCriticality: "important",
    });
    expect(firstReqs.region).toBeUndefined();

    // User customizes advanced settings.
    const custom = await call("opscrew_save_requirements", {
      answers: {
        provider: "hetzner",
        expectedMonthlyUsers: "1k-10k",
        budgetMonthly: "25 EUR",
        region: "us-east",
        uptime: "high",
        dataCriticality: "critical",
      },
    });
    expect(custom.isError, textOf(custom)).toBeFalsy();

    // Re-run with essential-only answers preserves previous advanced settings (high, critical).
    const rerun = await call("opscrew_save_requirements", {
      answers: {
        provider: "hetzner",
        expectedMonthlyUsers: "10k-100k",
        budgetMonthly: "30 EUR",
        region: "eu-central",
      },
    });
    expect(rerun.isError, textOf(rerun)).toBeFalsy();
    const rerunReqs = await readArtifact("requirements", files.requirements);
    expect(rerunReqs).toMatchObject({
      expectedMonthlyUsers: "10k-100k",
      budgetMonthly: { amount: 30, currency: "EUR" },
      region: "eu-central",
      uptime: "high",
      dataCriticality: "critical",
    });
  });
});
