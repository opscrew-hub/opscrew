/**
 * Encryption at rest in `opscrew provision` on a server OpsCrew created (feature 081): a
 * `--plan-only` run shows every plan the run that applies asks for, and changes nothing.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { IMAGES, runtimeDir } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ensureDeployKey, recordServerAddress } from "../shared";
import {
  createTestPhaseDeps,
  FakeGitHub,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import { type DataEncryptionStepInput, dataEncryptionStep } from "./encryption-step";

const APPLY = /opscrew-host: \S*apply/;

interface ServerState {
  /** The container is there and holds the app's data. */
  encrypted?: boolean;
  /** Every step's own check answers that it is in place. */
  settled?: boolean;
}

async function server(plan: DeployPlan, state: ServerState = {}) {
  const handler = new ScriptedApprovalHandler(() => true);
  const deps = await createTestPhaseDeps({ approvalHandler: handler });
  await ensureDeployKey(deps.paths, deps.redactor);
  await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
  const ran: string[] = [];
  const answer = (text: string): string => {
    if (/opscrew-host: privilege\b/.test(text)) return "docker\n";
    if (text.includes("opscrew-host: record.read")) return "";
    const direction = /opscrew-host: crypt-move-inventory-(in|out)/.exec(text)?.[1];
    if (direction !== undefined) {
      const paths = ["/srv/data/shop/db", "/srv/crypt/shop/data/db"];
      const [from, to] = direction === "in" ? paths : paths.reverse();
      return `data\tdb\t${from}\t${to}\t50000000\nsnapshots\t0\n`;
    }
    if (text.includes("data-crypt.inspect")) {
      return state.encrypted === true
        ? "backing=file\nbackingPresent=yes\nmounted=yes\n"
        : "backing=file\nbackingPresent=no\nmounted=no\n";
    }
    if (text.includes("printf 'present"))
      return state.encrypted === true ? "present\n" : "absent\n";
    return state.settled === true ? "state=in-place\n" : "ok\n";
  };
  const remote = (host: string): RemoteExec => ({
    host,
    run: async (command, options) => {
      const text = `${command}\n${options?.input ?? ""}`;
      ran.push(text);
      return { exitCode: 0, stdout: answer(text), stderr: "" };
    },
  });
  const github = new FakeGitHub();
  const input: DataEncryptionStepInput = {
    plan,
    services: { remote },
    hadDeployment: true,
    files: [
      {
        path: `${runtimeDir(plan)}/compose.yaml`,
        content:
          "services:\n  db:\n    image: postgres:17\n    volumes:\n      - /srv/data/shop/db:/var/lib/postgresql/data\n",
      },
    ],
    outputs: async () => ({}),
    repository: "acme/shop",
    github: { api: github, owner: "acme", repo: "shop", defaultBranch: "main" },
    command: "opscrew provision",
    phase: "provision",
  };
  /** Nothing was approved, stored or changed. */
  const expectOnlyRead = () => {
    expect(handler.requests).toEqual([]);
    expect(ran.filter((text) => APPLY.test(text))).toEqual([]);
    expect(github.secrets.size).toBe(0);
    expect([...github.environments.values()].flatMap((secrets) => [...secrets])).toEqual([]);
  };
  return { deps, handler, ran, input, expectOnlyRead };
}

describe("encryption at rest in a plan-only run (#536)", () => {
  const plain = testPlan({ postgres: true, deployed: true });
  const encrypted = DeployPlanSchema.parse({
    ...plain,
    dataEncryption: { backing: "file", sizeGb: 20 },
  });

  it("shows the container's, the unlock key's and the move's plans when it is turned on", async () => {
    const s = await server(encrypted);
    const shown = await dataEncryptionStep(s.deps, { ...s.input, planOnly: true });
    expect(shown.hostPlans.map(({ plan }) => plan.steps.map(({ state }) => state))).toEqual([
      ["change"],
      ["change"],
    ]);
    expect(shown.move).toMatchObject({ applied: false, plan: { direction: "in" } });
    expect(shown.applied).toBe(false);
    s.expectOnlyRead();
    // The hashes are stable, so the run that applies asks for the same ones.
    const again = await dataEncryptionStep(s.deps, { ...s.input, planOnly: true });
    expect(again.hostPlans.map(({ hash }) => hash)).toEqual(
      shown.hostPlans.map(({ hash }) => hash),
    );
    expect(again.move?.planHash).toBe(shown.move?.planHash);
  });

  it("shows the plan that moves the data out when it is turned off, and nothing where it never was", async () => {
    const off = await server(plain, { encrypted: true });
    const shown = await dataEncryptionStep(off.deps, { ...off.input, planOnly: true });
    expect(shown.move).toMatchObject({ applied: false, plan: { direction: "out" } });
    expect(shown.hostPlans).toHaveLength(1);
    off.expectOnlyRead();

    const never = await server(plain);
    const nothing = await dataEncryptionStep(never.deps, { ...never.input, planOnly: true });
    expect(nothing).toMatchObject({ hostPlans: [], applied: false });
    expect(nothing.move).toBeUndefined();
    never.expectOnlyRead();
  });

  it("asks for no approval of what is in place", async () => {
    const s = await server(encrypted, { encrypted: true, settled: true });
    const { github: _github, ...input } = s.input;
    const shown = await dataEncryptionStep(s.deps, { ...input, planOnly: true });
    expect(shown.hostPlans.flatMap(({ plan }) => plan.steps.map(({ state }) => state))).toEqual([
      "in-place",
      "in-place",
    ]);
    expect(shown.move).toBeUndefined();
    s.expectOnlyRead();
  });

  it("applies on a server OpsCrew created as root through the pinned image", async () => {
    const s = await server(encrypted);
    const { github: _github, ...input } = s.input;
    const applied = await dataEncryptionStep(s.deps, { ...input, hadDeployment: false });
    expect(applied.applied).toBe(true);
    expect(s.handler.requests.map(({ kind }) => kind)).toEqual(["host-apply", "host-apply"]);
    const scripts = s.ran.filter((text) => APPLY.test(text));
    expect(scripts.length).toBeGreaterThan(0);
    expect(scripts.some((text) => text.includes(IMAGES.caddy.ref))).toBe(true);
  });
});
