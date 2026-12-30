import { findExecutable } from "@opscrew/core";
import { PREVIEW_GATE_RUNNER_NETWORK, PREVIEW_GATE_RUNNER_SERVICE } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import type { ExtraService } from "../portainer/__fixtures__/swarm";
import {
  type GateWorldOptions,
  gateStack,
  gateWorld,
  PACKAGE_TOKEN,
  PORTAINER_TOKEN,
  STRIPE,
  TUNNEL_TOKEN,
} from "../previews/__fixtures__/gate";
import { runSecure } from "./run";

type Services = Record<string, Record<string, unknown>>;

/** The gate set up, and then `opscrew secure` (which changes nothing in Portainer). */
async function provisioned(options: GateWorldOptions = {}) {
  const others: ExtraService[] = [];
  const w = await gateWorld({ ...options, portainer: { services: others, ...options.portainer } });
  await w.run();
  const secure = async () => {
    const before = w.fake.mutations().length;
    const { deps, handler } = await w.deps();
    const result = await runSecure(deps, {
      scanners: [],
      offline: true,
      tcpConnect: async () => {
        throw new Error("No port of the user's Docker host is looked at.");
      },
      portainer: w.services.portainer,
    });
    expect(w.fake.mutations()).toHaveLength(before);
    expect(handler.requests).toEqual([]);
    const said = JSON.stringify([result, deps.audit.entries]) + deps.reporter.text();
    for (const secret of [STRIPE, TUNNEL_TOKEN, PORTAINER_TOKEN, PACKAGE_TOKEN]) {
      expect(said).not.toContain(secret);
    }
    const failed = result.hostChecks.filter(({ status }) => status === "fail");
    return { result, failed };
  };
  /** Someone edits the gate's stack in Portainer. */
  const tamper = (edit: (services: Services, networks: Services) => void) => {
    const stack = gateStack(w);
    if (stack === undefined) throw new Error("no gate");
    const [marker] = stack.file.split("\n");
    const file = parse(stack.file) as { services: Services; networks: Services };
    edit(file.services, file.networks);
    stack.file = `${marker}\n${stringify(file)}`;
  };
  return { ...w, others, secure, tamper };
}

describe.skipIf(!findExecutable("git"))("opscrew secure for previews behind the gate", () => {
  it("passes right after provision, and says what the gate could reach", async () => {
    const w = await provisioned();
    const { result, failed } = await w.secure();
    expect(failed).toEqual([]);
    const ids = result.hostChecks.map(({ id }) => id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "portainer-connection",
        "stack-preview-gate",
        "stack-preview-gate-static",
        "preview-gate-neighbours",
      ]),
    );
    expect(result.report).toContain("controls the whole Swarm");
    // Never the checks of an app, which this environment doesn't run.
    expect(ids.filter((id) => id.startsWith("stack-app"))).toEqual([]);
  }, 120_000);

  it.each<[string, string, (services: Services, networks: Services) => void]>([
    [
      "a runner on a network",
      "is on a network with a way in or out",
      (services) => {
        (services[PREVIEW_GATE_RUNNER_SERVICE] as Record<string, unknown>).networks = ["gate"];
      },
    ],
    [
      "another service on the runner's network",
      "is on a network with a way in or out",
      (services) => {
        (services.caddy as Record<string, unknown>).networks = [PREVIEW_GATE_RUNNER_NETWORK];
      },
    ],
    [
      "a way out of the runner's network",
      "is on a network with a way in or out",
      (_services, networks) => {
        delete (networks[PREVIEW_GATE_RUNNER_NETWORK] as Record<string, unknown>).internal;
      },
    ],
    [
      "the Docker socket in the half that takes requests",
      "caddy mounts the Docker socket",
      (services) => {
        (services.caddy as Record<string, unknown>).volumes = [
          "/var/run/docker.sock:/var/run/docker.sock",
        ];
      },
    ],
    [
      "a published port",
      "publishes",
      (services) => {
        (services.caddy as Record<string, unknown>).ports = ["8080:80"];
      },
    ],
    [
      "a privileged service",
      "privileged",
      (services) => {
        (services[PREVIEW_GATE_RUNNER_SERVICE] as Record<string, unknown>).privileged = true;
      },
    ],
    [
      "a writable root filesystem",
      "can write to its own root filesystem",
      (services) => {
        delete (services[PREVIEW_GATE_RUNNER_SERVICE] as Record<string, unknown>).read_only;
      },
    ],
    [
      "Docker's default capabilities",
      "keeps Docker's default capabilities",
      (services) => {
        delete (services[PREVIEW_GATE_RUNNER_SERVICE] as Record<string, unknown>).cap_drop;
      },
    ],
  ])(
    "fails a gate with %s",
    async (_what, message, edit) => {
      const w = await provisioned();
      w.tamper(edit);
      const { failed } = await w.secure();
      expect(failed.map((check) => check.message).join("\n")).toContain(message);
    },
    120_000,
  );

  it("fails a gate that comes from Git, or that a webhook changes", async () => {
    const w = await provisioned();
    const stack = gateStack(w);
    if (stack === undefined) throw new Error("no gate");
    stack.AutoUpdate = {
      Webhook: "0f0f0f0f-0000-4000-8000-000000000000",
      ForcePullImage: false,
      ForceUpdate: false,
    };
    const { failed } = await w.secure();
    expect(failed.map(({ id }) => id)).toEqual(["stack-preview-gate-static"]);
  }, 120_000);

  it("fails when another stack joined the Swarm, and when the gate is gone", async () => {
    const w = await provisioned();
    w.others.push({ name: "shop_db", stack: "shop", image: "postgres:17" });
    const { failed } = await w.secure();
    expect(failed).toMatchObject([{ id: "preview-gate-neighbours", severity: "critical" }]);
    expect(failed[0]?.message).toContain('This Docker Swarm also has "shop"');
    expect(failed[0]?.message).not.toContain("Nothing was changed.");
    w.others.splice(0);
    w.fake.stacks.splice(0, w.fake.stacks.length);
    expect((await w.secure()).failed.map(({ id }) => id)).toEqual(["stack-preview-gate"]);
  }, 120_000);
});
