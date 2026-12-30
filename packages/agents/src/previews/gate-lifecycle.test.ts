import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { previewGateNames } from "@opscrew/connector-portainer";
import type { FetchLike } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  PREVIEW_GATE_CLOSE,
  PREVIEW_GATE_RUNNER_PATH,
  PREVIEW_GATE_RUNNER_SERVICE,
  previewGateStackName,
  SWARM_PREVIEW_LABEL,
  swarmPreviewStackPrefix,
} from "@opscrew/iac-templates";
import { readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runDestroy } from "../destroy/run";
import type { DestroyOptions } from "../destroy/types";
import type { ExtraService, GateExec } from "../portainer/__fixtures__/swarm";
import { swarmPinFile } from "../portainer/swarm";
import { portainerValueKeyFile, REGISTRY_TOKEN_VAR } from "../provision/portainer";
import { deleteTunnelIn, fakeTunnelApi } from "../shared/__fixtures__/tunnel";
import { componentStatusReport } from "../status/run";
import { gatePreviewTestPlan, PREVIEW_ZONE, writeFakeState } from "../testing";
import { verifyPreviews } from "../verify/previews";
import {
  failure,
  GATE,
  type GateWorldOptions,
  gateStack,
  gateToken,
  gateWorld,
  PACKAGE_TOKEN,
  PORTAINER_TOKEN,
  STRIPE,
} from "./__fixtures__/gate";
import { destroyPreview } from "./destroy";
import { previewGateTokenFile } from "./gate-tokens";
import { listPreviews } from "./list";
import { previewLogs } from "./logs";

const HELPER = "/usr/local/libexec/opscrew-swarm-preview";
const HOST = `pr-42-a1b2c3d4e5.${PREVIEW_ZONE}`;
const LIST = [
  `42 running ${"ab".repeat(20)} 1791590400 1791676800 sha256:${"cd".repeat(32)} ${HOST}`,
  "opscrew-swarm-preview: listed 1/3",
].join("\n");
const PREVIEW = "opscrew-shop-preview-pr-42";
const LABEL = "dev.opscrew.preview";

/** The Swarm's command in the gate's runner: preview 42 runs, until it is removed. */
const answers: GateExec = (command) => {
  if (command.at(-1) === "list") return { exitCode: 0, output: `${LIST}\n` };
  if (command.at(-2) === "down") {
    return { exitCode: 0, output: "opscrew-swarm-preview: removed ok\n" };
  }
  if (command.at(-2) === "logs") {
    return {
      exitCode: 0,
      output: `app started with ${STRIPE}\nopscrew-swarm-preview: listed ok\n`,
    };
  }
  return { exitCode: 0 };
};

/** A gate that is set up, with its previews' plan as provision left it. */
async function provisioned(options: GateWorldOptions = {}) {
  const w = await gateWorld({ ...options, portainer: { gateExec: answers, ...options.portainer } });
  await w.run();
  const { deps, handler } = await w.deps();
  const plan = await readArtifact("plan", deps.paths.files.plan);
  return { ...w, depsFor: w.deps, deps, handler, plan, portainer: w.services.portainer };
}

it("names the gate the same where it is rendered and where Portainer is asked for it", () => {
  const names = previewGateNames("shop-preview");
  expect(names.stack).toBe(previewGateStackName("shop-preview"));
  expect(names.runner).toBe(`${names.stack}_${PREVIEW_GATE_RUNNER_SERVICE}`);
  expect(names.previews).toBe(swarmPreviewStackPrefix("shop-preview"));
  expect(SWARM_PREVIEW_LABEL).toBe(LABEL);
});

describe.skipIf(!findExecutable("git"))("previews behind the gate (113, D7)", () => {
  it("lists, reads and removes one through Portainer with the user's token, never with GitHub's", async () => {
    const w = await provisioned();
    const services = { portainer: w.portainer };
    expect(await listPreviews(w.deps, w.plan, { services })).toMatchObject({
      count: 1,
      cap: 3,
      previews: [{ number: 42, state: "running", address: `https://${HOST}` }],
    });
    const lines = await previewLogs(w.deps, w.plan, "42", { services });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^app started with /);
    expect(lines[0]).not.toContain(STRIPE);

    await destroyPreview(w.deps, w.plan, "42", { services });
    expect(w.handler.requests.at(-1)).toMatchObject({
      kind: "remote-exec",
      allowDestroy: true,
      confirmPhrase: "pr-42",
    });
    expect(w.handler.requests.at(-1)?.details).toContain(
      "In the preview gate on your Docker Swarm",
    );
    expect(w.fake.gateCommands).toEqual([
      [HELPER, "shop-preview", "list"],
      [HELPER, "shop-preview", "logs", "42"],
      [HELPER, "shop-preview", "down", "42"],
    ]);
    expect(w.deps.audit.entries.slice(-1)[0]).toMatchObject({ target: "preview gate" });
    const bodies = JSON.stringify(w.fake.bodies);
    expect(bodies).not.toContain(await gateToken(w));
    expect(w.deps.reporter.text()).not.toContain(PORTAINER_TOKEN);
  }, 120_000);

  it("takes no number but a pull request's, and reaches nothing for another", async () => {
    const w = await provisioned();
    const services = { portainer: w.portainer };
    for (const number of ["0", "42 down 7", "42;id", "-1", "1234567", "../7", ""]) {
      const error = await failure(destroyPreview(w.deps, w.plan, number, { services }));
      expect(error.code).toBe("INVALID_INPUT");
    }
    expect(w.fake.gateCommands).toEqual([]);
    expect(w.handler.requests).toEqual([]);
  }, 120_000);

  it("says that the gate isn't running, and how to put it back", async () => {
    const w = await provisioned();
    w.fake.stacks.splice(0, w.fake.stacks.length);
    const error = await failure(
      listPreviews(w.deps, w.plan, { services: { portainer: w.portainer } }),
    );
    expect(error.message).toContain("The preview gate isn't running in your Portainer");
    expect(error.hint).toContain("opscrew provision --env preview");
  }, 120_000);

  it("shows the gate and its previews in status", async () => {
    const w = await provisioned();
    const report = await componentStatusReport(w.deps, w.plan, {
      services: { portainer: w.portainer },
    });
    const text = report.lines.join("\n");
    expect(text).toContain(`The preview gate runs in your Portainer (stack ${GATE}).`);
    expect(text).toContain("pr-42");
    expect(report.resources).toBeUndefined();
  }, 120_000);

  it.each<[string, number | Error, string, string]>([
    ["passes when it refuses a request without its token", 401, "pass", "HTTP 401"],
    ["fails when it answers one", 200, "fail", "answered a request without its token (HTTP 200)"],
    ["fails when the tunnel has no connector", 530, "fail", "HTTP 530 instead of the gate's own"],
    ["fails when nothing answers", new Error("connect ECONNREFUSED"), "fail", "did not answer"],
  ])(
    "verify asks the gate from outside, and %s",
    async (_, answer, status, says) => {
      const w = await provisioned();
      const asked: { url: string; init: RequestInit | undefined }[] = [];
      const fetch: FetchLike = async (url, init) => {
        if (!String(url).startsWith(`https://gate.${PREVIEW_ZONE}/`)) {
          return new Response("ok", { status: 200 });
        }
        asked.push({ url: String(url), init });
        if (answer instanceof Error) throw answer;
        return new Response("", { status: answer });
      };
      const result = await verifyPreviews(w.deps, w.plan, {
        flag: " --env preview",
        fetch,
        portainer: w.portainer,
        resolver: { resolve4: async () => [], resolve6: async () => [] } as never,
        tlsConnect: async () => {
          throw new Error("no network in tests");
        },
      });
      const check = result.checks.find(({ id }) => id === "preview-gate");
      expect(check).toMatchObject({ status });
      expect(check?.message).toContain(says);
      expect(result.checks.find(({ id }) => id === "preview-server")).toMatchObject({
        status: "pass",
        title: "The preview gate answers and lists its previews",
      });
      expect(asked).toHaveLength(1);
      expect(new Headers(asked[0]?.init?.headers).get("authorization")).toBeNull();
    },
    120_000,
  );
});

/** {@link provisioned}, ready for `opscrew destroy`: preview 42 runs until the gate closes. */
async function deployed(options: GateWorldOptions = {}, extra: ExtraService[] = []) {
  const running: ExtraService[] = [
    { name: `${PREVIEW}_app`, stack: PREVIEW, labels: { [LABEL]: "shop-preview" } },
  ];
  const added: ExtraService[] = [];
  const w = await provisioned({
    ...options,
    portainer: {
      ...options.portainer,
      services: added,
      gateExec: (command) => {
        if (command.at(-1) !== PREVIEW_GATE_CLOSE) return answers(command);
        w.events.push("gate:close");
        added.splice(0, added.length, ...extra);
        return { exitCode: 0 };
      },
    },
  });
  added.push(...running, ...extra);
  await writeFakeState(w.deps.paths);
  w.engine.scenario.changes = [];
  deleteTunnelIn(w.engine, w.events, (options) => options?.destroy === true);
  const { request } = w.fake;
  w.fake.request = async (init) => {
    if (init.method === "DELETE") w.events.push(`portainer:${init.path.split("?")[0]}`);
    return request(init);
  };
  const api = fakeTunnelApi({
    events: w.events,
    connectorRunning: () => gateStack(w) !== undefined,
    closeAfter: 1,
  });
  const destroy = async (destroyOptions: DestroyOptions = {}, answer?: () => boolean) => {
    const { deps, handler } = await w.depsFor("preview", answer);
    deps.fetch = api.fetch;
    deps.env.CLOUDFLARE_API_TOKEN = fakeSecret("cloudflare-token", "gate destroy");
    const promise = runDestroy(deps, {
      services: {
        engine: w.services.engine,
        github: w.github,
        cloudflare: { verifyToken: async () => ({ ok: true, message: "ok" }) },
        ...(w.services.sharedCloudflare === undefined
          ? {}
          : { sharedCloudflare: w.services.sharedCloudflare }),
        sleep: async () => undefined,
        portainer: {
          ...(w.portainer?.client === undefined ? {} : { client: w.portainer.client }),
          wait: { now: () => 0, sleep: async () => undefined },
        },
      },
      confirm: async () => true,
      ...destroyOptions,
    });
    return { promise, deps, requests: handler.requests };
  };
  w.events.length = 0;
  return Object.assign(w, { destroy });
}

describe.skipIf(!findExecutable("git"))("opscrew destroy for previews behind the gate", () => {
  it("closes the gate, removes its stack, volumes and configs, then the tunnel and GitHub's token", async () => {
    const w = await deployed();
    const stackId = gateStack(w)?.Id;
    const configs = [...w.fake.configs.keys()];
    expect(configs.length).toBeGreaterThan(0);
    const { promise, deps, requests } = await w.destroy();
    const result = await promise;

    expect(w.fake.gateCommands.at(-1)).toEqual([PREVIEW_GATE_RUNNER_PATH, PREVIEW_GATE_CLOSE]);
    const { events } = w;
    const at = (event: string) => events.indexOf(event);
    expect(at("gate:close")).toBeGreaterThanOrEqual(0);
    expect(at(`portainer:/api/stacks/${stackId}`)).toBeGreaterThan(at("gate:close"));
    expect(at("iac-apply")).toBeGreaterThan(at(`portainer:/api/stacks/${stackId}`));
    expect(at("iac-apply")).toBeGreaterThan(at("poll"));
    expect(w.fake.stacks).toEqual([]);
    expect(w.fake.configs.size).toBe(0);
    expect(w.fake.volumes).toEqual([]);

    // Approved by its hash with allowDestroy and the typed name, and says that the data goes.
    const asked = requests.find(({ kind }) => kind === "stack-apply");
    expect(asked).toMatchObject({
      allowDestroy: true,
      confirmPhrase: "shop-preview",
      planHash: result.stackPlan,
    });
    expect(asked?.details).toContain("Every preview is removed with its data");
    expect(requests.map(({ kind }) => kind).slice(0, 2)).toEqual(["iac-apply", "stack-apply"]);

    // Nothing of the gate stays in GitHub, or on this computer.
    expect(result.secretsRemoved).toContain("OPSCREW_PREVIEW_GATE_TOKEN");
    const left = [...w.github.environments].flatMap(([, secrets]) => [...secrets.keys()]);
    expect([...left, ...w.github.secrets.keys()]).toEqual([]);
    expect(existsSync(previewGateTokenFile(deps.paths).file)).toBe(false);
    expect(existsSync(swarmPinFile(deps.paths))).toBe(false);
    expect(existsSync(portainerValueKeyFile(deps.paths))).toBe(false);
    const plans = await readdir(deps.paths.files.plansDir).catch(() => []);
    expect(plans.filter((file) => file.startsWith("stack-"))).toEqual([]);
    const plan = await readArtifact("plan", deps.paths.files.plan);
    expect(plan.deployment.destroyedAt).toBeDefined();
    expect(plan.approvals.map(({ kind }) => kind)).toContain("stack-apply");
  }, 120_000);

  it("leaves a stack alone that only has a preview's name", async () => {
    const other = "opscrew-shop-preview-pr-7";
    const w = await deployed({}, [{ name: `${other}_app`, stack: other, image: "nginx:1" }]);
    const { promise } = await w.destroy();
    const result = await promise;
    expect(result.remaining.join("\n")).toContain(`The stack ${other}, which only has a preview's`);
    expect(w.events.some((event) => event.includes(other))).toBe(false);
  }, 120_000);

  it("removes nothing without the approval", async () => {
    const w = await deployed();
    const { promise } = await w.destroy({}, () => false);
    expect((await failure(promise)).code).toBe("APPROVAL_REFUSED");
    expect(w.events).toEqual([]);
    expect(gateStack(w)).toBeDefined();
    expect(w.github.environments.get("preview")?.has("OPSCREW_PREVIEW_GATE_TOKEN")).toBe(true);
    expect(existsSync(previewGateTokenFile(w.deps.paths).file)).toBe(true);
  }, 120_000);

  it("takes the package token along, and says where to delete it", async () => {
    const w = await deployed({
      plan: gatePreviewTestPlan({ deployed: false, previews: { privateImage: true } }),
      publicImage: false,
      env: { [REGISTRY_TOKEN_VAR]: PACKAGE_TOKEN },
      scopes: "read:packages",
    });
    expect(JSON.stringify(w.fake.stacks)).toContain(PACKAGE_TOKEN);
    const { promise, deps } = await w.destroy();
    const result = await promise;
    expect(JSON.stringify(w.fake.stacks)).not.toContain(PACKAGE_TOKEN);
    expect(result.remaining.join("\n")).toContain("https://github.com/settings/tokens");
    expect(deps.reporter.text()).not.toContain(PACKAGE_TOKEN);
  }, 120_000);
});
