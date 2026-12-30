import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import {
  FakeK8sCluster,
  forbiddenFetch,
  ScriptedRunner,
  TEST_K8S_IMAGE,
  testKubernetesPlan,
} from "@opscrew/agents/testing";
import { resolveProjectPaths } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { resolveMcpDeps } from "../deps";
import { registerDeployTools } from "./deploy";
import { registerDesignTools } from "./design";
import { registerInterviewTools } from "./interview";
import { registerLogsTool } from "./logs";
import { registerStatusTool } from "./status";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const K8S_PLAN_HASH = "b2".repeat(32);

async function makeProject() {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-mcp-k8s-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const env = { OPSCREW_HOME: path.join(dir, "home") };
  const paths = resolveProjectPaths(dir, { env });
  const plan = testKubernetesPlan({ namespace: "shop-prod", deployed: true });
  await writeArtifact("plan", paths.files.plan, plan);
  return { dir, env, plan };
}

async function connect(server: McpServer) {
  const client = new Client({ name: "opscrew-test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  return async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;
}

const textOf = (result: CallToolResult) =>
  result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");

describe("planning for the user's Kubernetes cluster over MCP (T11115)", () => {
  it("asks, saves and designs for the namespace the user names", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "opscrew-mcp-k8s-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "shop",
        scripts: { start: "node server.js" },
        dependencies: { express: "^5.0.0" },
      }),
    );
    await writeFile(
      path.join(dir, "server.js"),
      'require("express")().listen(process.env.PORT || 3000);\n',
    );
    const token = fakeSecret("generic-password", "k8s-mcp-login");
    const kubeconfig = path.join(dir, "home", "kubeconfig");
    await mkdir(path.dirname(kubeconfig), { recursive: true });
    await writeFile(
      kubeconfig,
      JSON.stringify({
        "current-context": "home",
        clusters: [{ name: "home", cluster: { server: "https://k3s.example.com:6443" } }],
        contexts: [{ name: "home", context: { cluster: "home", user: "home" } }],
        users: [{ name: "home", user: { token } }],
      }),
    );
    const deps = resolveMcpDeps({
      version: "0.0.0-test",
      env: { OPSCREW_HOME: path.join(dir, "home"), KUBECONFIG: kubeconfig },
      fetch: forbiddenFetch,
      runner: new ScriptedRunner(),
      cwd: dir,
    });
    const server = new McpServer({ name: "opscrew-test", version: "0.0.0" });
    const cluster = new FakeK8sCluster({ namespace: "shop" });
    registerInterviewTools(server, deps);
    registerDesignTools(server, deps, { kubernetes: { client: cluster.createClient() } });
    const call = await connect(server);

    const open = textOf(await call("opscrew_interview_questions", { projectDir: dir }));
    expect(open).toContain('Only when the user chooses "kubernetes"');
    expect(open).not.toContain("k3s.example.com");
    const asked = textOf(
      await call("opscrew_interview_questions", { projectDir: dir, provider: "kubernetes" }),
    );
    expect(asked).toContain("kubernetes.namespace");
    expect(asked).toContain("home");
    expect(asked).not.toContain(token);
    // No domain is saved yet: the tunnel is offered with what it needs.
    expect(asked).toContain("kubernetes.web");
    expect(asked).toContain("needs a domain whose DNS is on Cloudflare");

    const saved = await call("opscrew_save_requirements", {
      projectDir: dir,
      answers: {
        provider: "kubernetes",
        expectedMonthlyUsers: "<1k",
        domain: "shop.example.com",
        dnsProvider: "other",
        "kubernetes.context": "home",
        "kubernetes.namespace": "shop",
      },
    });
    expect(saved.isError, textOf(saved)).not.toBe(true);
    expect(textOf(saved)).toContain('Kubernetes cluster, namespace "shop"');

    const options = await call("opscrew_design_options", { projectDir: dir });
    expect(options.isError, textOf(options)).not.toBe(true);
    expect(textOf(options)).toContain("no server price");
    expect(textOf(options)).not.toContain("GB RAM");
    expect(options.structuredContent).toMatchObject({ kubernetes: true });

    const selected = await call("opscrew_select_design", {
      projectDir: dir,
      optionId: "kubernetes",
    });
    expect(selected.isError, textOf(selected)).not.toBe(true);
    const plan = await readArtifact("plan", path.join(dir, "opscrew", "plan.yaml"));
    expect(plan.target).toMatchObject({ provider: "kubernetes", namespace: "shop" });
    expect(cluster.objects.size).toBe(0);

    const { files } = resolveProjectPaths(dir, { env: deps.env });
    await mkdir(path.dirname(files.scanReportMd), { recursive: true });
    await writeFile(files.scanReportMd, "# Scan");
    const after = new McpServer({ name: "opscrew-test", version: "0.0.0" });
    registerStatusTool(after, deps, {
      services: { kubernetes: { client: cluster.createClient() } },
    });
    const status = await (await connect(after))("opscrew_status", { projectDir: dir });
    expect(status.isError, textOf(status)).not.toBe(true);
    expect(textOf(status)).toContain("npx opscrew provision --image <repository>@sha256:<digest>");
  });
});

describe("Kubernetes MCP tools (T11112)", () => {
  it("opscrew_status reports Kubernetes Deployments, Pods, HPA, and events", async () => {
    const { dir, env } = await makeProject();
    const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
    cluster.put({
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: {
        name: "shop-web",
        namespace: "shop-prod",
        labels: {
          "app.kubernetes.io/managed-by": "opscrew",
          "opscrew.dev/app": "shop",
          "opscrew.dev/env": "prod",
          "opscrew.dev/component": "web",
        },
      },
      spec: {
        replicas: 2,
        template: { spec: { containers: [{ name: "web", image: TEST_K8S_IMAGE }] } },
      },
      status: { replicas: 2, readyReplicas: 2, availableReplicas: 2, updatedReplicas: 2 },
    });
    cluster.put({
      apiVersion: "v1",
      kind: "Pod",
      metadata: {
        name: "shop-web-0",
        namespace: "shop-prod",
        labels: {
          "app.kubernetes.io/managed-by": "opscrew",
          "opscrew.dev/app": "shop",
          "opscrew.dev/env": "prod",
          "opscrew.dev/component": "web",
        },
      },
      status: {
        phase: "Running",
        containerStatuses: [{ name: "web", ready: true, restartCount: 0 }],
      },
    });
    cluster.put({
      apiVersion: "v1",
      kind: "Event",
      metadata: {
        name: "shop-web-0.backoff",
        namespace: "shop-prod",
      },
      type: "Warning",
      reason: "BackOff",
      message: "Back-off restarting failed container",
      involvedObject: { kind: "Pod", name: "shop-web-0" },
    });

    const deps = resolveMcpDeps({
      version: "0.0.0-test",
      env,
      fetch: forbiddenFetch,
      runner: new ScriptedRunner(),
      cwd: dir,
    });
    const server = new McpServer({ name: "opscrew", version: "0.0.0-test" });
    registerStatusTool(server, deps, {
      services: { kubernetes: { client: cluster.createClient() } },
    });
    const call = await connect(server);

    const res = await call("opscrew_status", { projectDir: dir });
    expect(res.isError).not.toBe(true);
    expect(textOf(res)).toContain("shop-web");
    expect(textOf(res)).toContain("BackOff");
    expect(res.structuredContent).toMatchObject({
      kubernetes: { namespace: "shop-prod" },
    });
  });

  it("opscrew_logs reads Kubernetes pod logs and supports previous: true", async () => {
    const { dir, env } = await makeProject();
    const cluster = new FakeK8sCluster({
      namespace: "shop-prod",
      podLogs: {
        "shop-web-0": {
          current: "2026-10-11T11:00:00Z current line\n",
          previous: "2026-10-11T10:59:00Z previous crash line\n",
        },
      },
    });
    cluster.put({
      apiVersion: "v1",
      kind: "Pod",
      metadata: {
        name: "shop-web-0",
        namespace: "shop-prod",
        labels: {
          "app.kubernetes.io/managed-by": "opscrew",
          "opscrew.dev/app": "shop",
          "opscrew.dev/env": "prod",
          "opscrew.dev/component": "web",
        },
      },
      status: {
        phase: "Running",
        containerStatuses: [{ name: "web", ready: true, restartCount: 1 }],
      },
    });

    const deps = resolveMcpDeps({
      version: "0.0.0-test",
      env,
      fetch: forbiddenFetch,
      runner: new ScriptedRunner(),
      cwd: dir,
    });
    const server = new McpServer({ name: "opscrew", version: "0.0.0-test" });
    registerLogsTool(server, deps, {
      services: { kubernetes: { client: cluster.createClient() } },
    });
    const call = await connect(server);

    const cur = await call("opscrew_logs", { projectDir: dir });
    expect(cur.isError).not.toBe(true);
    expect(textOf(cur)).toContain("current line");

    const prev = await call("opscrew_logs", { projectDir: dir, previous: true });
    expect(prev.isError).not.toBe(true);
    expect(textOf(prev)).toContain("previous crash line");
  });

  it("opscrew_plan returns k8sPlanHash with terminal command, and opscrew_apply refuses Kubernetes cleanly", async () => {
    const { dir, env } = await makeProject();
    const deps = resolveMcpDeps({
      version: "0.0.0-test",
      env,
      fetch: forbiddenFetch,
      runner: new ScriptedRunner(),
      cwd: dir,
    });
    const server = new McpServer({ name: "opscrew", version: "0.0.0-test" });
    registerDeployTools(server, deps, {
      runProvision: async () => ({
        applied: false,
        outputs: {},
        k8sPlanHash: K8S_PLAN_HASH,
      }),
    });
    const call = await connect(server);

    const planned = await call("opscrew_plan", { projectDir: dir });
    expect(planned.isError).not.toBe(true);
    expect(textOf(planned)).toContain("npx opscrew provision");
    expect(textOf(planned)).toContain(K8S_PLAN_HASH);
    expect(planned.structuredContent).toMatchObject({
      k8sPlanHash: K8S_PLAN_HASH,
    });

    const applied = await call("opscrew_apply", {
      projectDir: dir,
      planHash: K8S_PLAN_HASH,
    });
    expect(applied.isError).toBe(true);
    expect(textOf(applied)).toContain("opscrew provision");
  });
});
