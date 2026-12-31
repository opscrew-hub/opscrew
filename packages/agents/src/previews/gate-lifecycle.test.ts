import { existsSync } from "node:fs";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { previewGateNames } from "@opscrew/connector-portainer";
import type { FetchLike } from "@opscrew/contracts";
import { findExecutable, tfstateFile } from "@opscrew/core";
import {
  PREVIEW_GATE_CLOSE,
  PREVIEW_GATE_RUNNER_PATH,
  PREVIEW_GATE_RUNNER_SERVICE,
  previewGateStackName,
  SWARM_PREVIEW_LABEL,
  swarmPreviewStackPrefix,
} from "@opscrew/iac-templates";
import { type DeployPlan, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { plansOnly } from "../destroy/__fixtures__/plan-only";
import type { ExtraService, GateExec } from "../portainer/__fixtures__/swarm";
import { swarmPinFile } from "../portainer/swarm";
import { portainerValueKeyFile, REGISTRY_TOKEN_VAR } from "../provision/portainer";
import { tunnelDeletePlanJson } from "../shared/__fixtures__/tunnel";
import { componentStatusReport } from "../status/run";
import { gatePreviewTestPlan, PREVIEW_ZONE, previewTestPlan } from "../testing";
import { verifyPreviews } from "../verify/previews";
import {
  failure,
  GATE,
  GATE_SECRET,
  type GateWorldOptions,
  gateStack,
  gateToken,
  gateWorld,
  mergeSetup,
  PACKAGE_TOKEN,
  PORTAINER_TOKEN,
  readyToDestroy,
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
      output: `== ${PREVIEW}_app ==\nas the command read it\nopscrew-swarm-preview: listed ok\n`,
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
    // Docker keeps a long line in parts, each with its time.
    const long = `${"a".repeat(16_380)}${STRIPE} end`;
    const time = "2026-10-11T11:00:01.000000123Z";
    const labels = { [LABEL]: "shop-preview" };
    const log = `${time} ${long.slice(0, 16_384)}${time} ${long.slice(16_384)}\n`;
    const w = await provisioned({
      portainer: {
        services: [
          { name: `${PREVIEW}_app`, stack: PREVIEW, labels, log },
          {
            name: `${PREVIEW}1_app`,
            stack: `${PREVIEW}1`,
            labels,
            log: `${time} another preview's\n`,
          },
        ],
      },
    });
    const services = { portainer: w.portainer };
    expect(await listPreviews(w.deps, w.plan, { services })).toMatchObject({
      count: 1,
      cap: 3,
      previews: [{ number: 42, state: "running", address: `https://${HOST}` }],
    });
    const lines = await previewLogs(w.deps, w.plan, "42", { services });
    expect(lines).toEqual([
      `== ${PREVIEW}_app ==`,
      expect.stringMatching(/^a+\[REDACTED:.+\] end$/),
    ]);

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
  const { request } = w.fake;
  w.fake.request = async (init) => {
    if (init.method === "DELETE") w.events.push(`portainer:${init.path.split("?")[0]}`);
    return request(init);
  };
  const destroy = await readyToDestroy({ ...w, deps: w.depsFor }, () => gateStack(w) !== undefined);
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
    expect(result.secretsRemoved).toContain(GATE_SECRET);
    const left = [...w.github.environments].flatMap(([, secrets]) => [...secrets.keys()]);
    expect([...left, ...w.github.secrets.keys()]).toEqual([]);
    expect(existsSync(previewGateTokenFile(deps.paths).file)).toBe(false);
    expect(existsSync(swarmPinFile(deps.paths))).toBe(false);
    expect(existsSync(portainerValueKeyFile(deps.paths))).toBe(false);
    const plans = await readdir(deps.paths.files.plansDir).catch(() => []);
    expect(plans.filter((file) => file.startsWith("stack-"))).toEqual([]);
    // The workflow stays in the repository, and would ask a gate that is gone.
    expect(result.remaining.join("\n")).toContain(".github/workflows/opscrew-preview.yml");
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

  it.each<[string, boolean, string, (plan: DeployPlan) => DeployPlan]>([
    ["by the token kept here", true, "may still be", (plan) => plan],
    ["by its stack, set up from another computer", false, "is still", (plan) => plan],
    [
      "by the token kept here, with another target too",
      true,
      "may still be",
      () => previewTestPlan(),
    ],
  ])(
    "stops when the previews were taken out of the plan by hand, %s",
    async (_, keepToken, says, changed) => {
      const w = await deployed();
      const { plan: file } = w.deps.paths.files;
      const whole = await readArtifact("plan", file);
      const plan = changed(whole);
      const { previews: _previews, ...environment } = plan.environment ?? {};
      const dns = { ...plan.dns, domain: `preview.${PREVIEW_ZONE}` };
      await writeArtifact("plan", file, { ...plan, environment, dns } as DeployPlan);
      const token = previewGateTokenFile(w.deps.paths).file;
      if (!keepToken) await rm(token);
      const before = w.fake.mutations().length;

      const { promise, requests } = await w.destroy();
      const stopped = await failure(promise);
      expect(stopped.code).toBe("PHASE_PRECONDITION");
      expect(stopped.message).toContain(`The preview gate of preview ${says} set up`);
      expect(stopped.message).toContain(GATE);
      expect(stopped.hint).toContain("Put environment.previews and the target back in");
      expect(stopped.hint).toContain("run `opscrew destroy --env preview`");
      expect(requests).toEqual([]);

      const again = await failure(w.run());
      expect(again.message).toBe(stopped.message);
      expect(again.hint).toContain("run `opscrew provision --env preview` again");
      expect(w.fake.mutations()).toHaveLength(before);
      expect(w.events).toEqual([]);
      expect(gateStack(w)).toBeDefined();

      // With them back, destroy removes the gate as ever.
      await writeArtifact("plan", file, whole);
      await (await w.destroy()).promise;
      expect(w.fake.stacks).toEqual([]);
      expect(existsSync(token)).toBe(false);
    },
    120_000,
  );

  /** Takes the previews out of the plan `file` by hand, and gives back how it was. */
  async function withoutPreviews(file: string): Promise<DeployPlan> {
    const plan = await readArtifact("plan", file);
    const { previews: _previews, ...environment } = plan.environment ?? {};
    const dns = { ...plan.dns, domain: `preview.${PREVIEW_ZONE}` };
    await writeArtifact("plan", file, { ...plan, environment, dns } as DeployPlan);
    return plan;
  }

  it("holds up nothing when the gate was only planned", async () => {
    const w = await gateWorld();
    const { deps } = await w.run({ planOnly: true });
    expect(existsSync(previewGateTokenFile(deps.paths).file)).toBe(true);
    await withoutPreviews(deps.paths.files.plan);
    // It goes on as an app's own stack, whose image and repository are private here.
    const further = await failure(w.run());
    expect(further.message).toContain("OPSCREW_REPO_READ_TOKEN is not set");
  }, 120_000);

  it("lets go of a gate that was destroyed, planned again and then given up", async () => {
    const w = await deployed();
    await mergeSetup(w);
    await (await w.destroy()).promise;
    const { files } = w.deps.paths;
    const token = previewGateTokenFile(w.deps.paths).file;
    // The state a destroy leaves is encrypted: it doesn't show that it is empty.
    expect(existsSync(tfstateFile(w.deps.paths))).toBe(true);
    await w.run({ planOnly: true });
    expect(existsSync(token)).toBe(true);

    // Given up: the plan goes on without them, whichever command comes first.
    const whole = await withoutPreviews(files.plan);
    expect((await failure(w.run())).message).toContain("OPSCREW_REPO_READ_TOKEN is not set");
    expect((await failure((await w.destroy()).promise)).message).toContain("Nothing is deployed");

    // With them, destroy has nothing to remove but the token that planning made, which
    // --plan-only leaves too.
    await writeArtifact("plan", files.plan, whole);
    const { promise } = await w.destroy({ planOnly: true });
    expect((await failure(promise)).message).toContain("Nothing is deployed");
    expect(existsSync(token)).toBe(true);
    expect((await failure((await w.destroy()).promise)).message).toContain("Nothing is deployed");
    expect(existsSync(token)).toBe(false);
  }, 180_000);

  it("removes nothing without the approval", async () => {
    const w = await deployed();
    const { promise } = await w.destroy({}, () => false);
    expect((await failure(promise)).code).toBe("APPROVAL_REFUSED");
    expect(w.events).toEqual([]);
    expect(gateStack(w)).toBeDefined();
    expect(w.github.environments.get("preview")?.has(GATE_SECRET)).toBe(true);
    expect(existsSync(previewGateTokenFile(w.deps.paths).file)).toBe(true);
  }, 120_000);

  it("--plan-only changes nothing and records nothing, also when nothing is left to delete", async () => {
    const w = await deployed();
    const { plan: file } = w.deps.paths.files;
    const token = previewGateTokenFile(w.deps.paths).file;
    const texts: string[] = [];
    const planned = () =>
      plansOnly(w.root, async () => {
        const { promise, deps } = await w.destroy({ planOnly: true });
        await promise.finally(() => texts.push(deps.reporter.text()));
      });
    const [whole, kept] = [await readArtifact("plan", file), await readFile(token, "utf8")];
    await planned();
    expect(texts[0]).toContain("Every preview is removed with its data");
    expect(w.events).toEqual([]);
    expect(gateStack(w)).toBeDefined();

    // A run that removed everything and was cut off before it recorded that.
    await (await w.destroy()).promise;
    await writeArtifact("plan", file, whole);
    await writeFile(token, kept);
    const plan = w.engine.plan.bind(w.engine);
    w.engine.plan = async (...args) => ({
      ...(await plan(...args)),
      changes: [],
      hasDestroy: false,
      planJson: tunnelDeletePlanJson([]),
    });
    const changes = [w.fake.mutations().length, w.engine.applied.length];
    await planned();
    expect(texts[1]).toContain("Nothing is left to delete");
    expect([w.fake.mutations().length, w.engine.applied.length]).toEqual(changes);
    expect((await readArtifact("plan", file)).deployment.destroyedAt).toBeUndefined();
    // Without the flag it clears what is left here.
    await (await w.destroy()).promise;
    expect(existsSync(token)).toBe(false);
  }, 180_000);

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
