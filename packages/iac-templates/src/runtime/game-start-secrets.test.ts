import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256Hex } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { noWebProcessPlan } from "../__fixtures__/plans";
import { renderGameAgentBounds } from "./game-agent";
import { renderGameAgentScript } from "./game-agent-script";
import { START_SECRETS } from "./game-start-secrets";
import { renderNativeGameAgentScript } from "./native-game-agent-script";

const dir = mkdtempSync(join(tmpdir(), "opscrew-start-secrets-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const value = "Zq3x".repeat(8);
const GROUP = "/system.slice/opscrew-gamesrv-bot.service";

function planOf(serverScript: string, rcon = false): DeployPlan {
  return DeployPlanSchema.parse({
    ...noWebProcessPlan({ provider: "own" }),
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: { serverScript },
      agent: {
        enabled: true,
        console: rcon ? "rcon" : "linuxgsm",
        allowedActions: ["status", "console-command", "console-stream"],
        ...(rcon
          ? { rcon: { port: 28016, passwordVar: "RCON_PASSWORD", protocol: "webrcon" } }
          : {}),
      },
    },
  });
}

let count = 0;
/** The rendered agent, with a console and processes of the test's own. */
async function agent(plan: DeployPlan, state: { screen: string; args?: string[][] }) {
  const script = renderNativeGameAgentScript(plan);
  const main = script.indexOf("// Start the approved service or one of its fixed helpers.");
  const file = join(dir, `agent-${count++}.mjs`);
  writeFileSync(file, `${script.slice(0, main)}export { createAgent };\n`);
  const { createAgent } = await import(pathToFileURL(file).href);
  const bounds = renderGameAgentBounds(plan)?.content ?? "";
  let socket: Socket | undefined;
  class Socket extends EventEmitter {
    bufferedAmount = 0;
    frames: Record<string, unknown>[] = [];
    terminate() {}
    constructor() {
      super();
      socket = this;
    }
    send(raw: string) {
      this.frames.push(JSON.parse(raw));
    }
  }
  createAgent({
    env: {
      OPSCREW_GAME_APP: "bot",
      OPSCREW_GAME_USER: "gamesrv-bot",
      OPSCREW_GAME_BOUNDS_FILE: "bounds",
      OPSCREW_GAME_BOUNDS_SHA256: sha256Hex(bounds),
      OPSCREW_GAME_CREDENTIALS_FILE: "credentials",
      OPSCREW_GAME_AUDIT_LOG: "audit",
    },
    read: (key: string) =>
      key === "bounds"
        ? bounds
        : `OPSCREW_GAME_AGENT_URL=wss://agent.example.com\nOPSCREW_GAME_AGENT_TOKEN=opscrew_game_agent_${"a1".repeat(24)}\n`,
    audit: () => {},
    execute: async (_file: string, args: string[]) => ({
      code: 0,
      stdout: args.some((arg) => arg.includes("linuxgsm-tail"))
        ? state.screen
        : args.includes("--property=ControlGroup")
          ? `${GROUP}\n`
          : "active\n",
    }),
    WebSocket: Socket,
    readKernel: (path: string) => {
      if (state.args === undefined) throw new Error("hidden");
      if (path === `/sys/fs/cgroup${GROUP}/cgroup.procs`)
        return state.args.map((_, index) => `${index + 10}\n`).join("");
      const args = state.args[Number(/^\/proc\/(\d+)\/cmdline$/.exec(path)?.[1]) - 10];
      if (args === undefined) throw new Error("no such file");
      return `${args.join("\0")}\0`;
    },
  })();
  const open = socket;
  if (open === undefined) throw new Error("No connection.");
  open.emit("open");
  return async (): Promise<string[]> => {
    await open.listeners("message")[0]?.(
      Buffer.from(JSON.stringify({ requestId: "r-1", action: "console-stream" })),
      false,
    );
    return (open.frames.at(-1)?.lines ?? []) as string[];
  };
}

const forms: [string, string[]][] = [
  ["pzserver", ["-adminpassword", value]],
  ["vhserver", ["-password", value]],
  ["fctrserver", ["--rcon-password", value]],
  ["rustserver", ["+rcon.password", value]],
  ["ns2server", ["-webpassword", value]],
  ["cs2server", ["+sv_setsteamaccount", value]],
  ["untserver", ["-gslt", value]],
  ["inssserver", [`-RconPassword=${value}`]],
  ["smserver", [`-PSW=${value}`]],
  ["wurmserver", [`adminpwd=${value}`]],
];
const argsOf = (secret: string[]) => ["./game", "-port", "1", ...secret, "-last"];

describe.each(forms)("the console of %s", (script, secret) => {
  const args = argsOf(secret);

  it("shows the line with the game's start parameters without the secret", async () => {
    // Also when the server hides the game's processes.
    for (const known of [undefined, [args]]) {
      const read = await agent(planOf(script), {
        screen: `Starting\n${args.join(" ")}\n${args.map((arg) => `"${arg}"`).join(", ")}\nready\n`,
        ...(known ? { args: known } : {}),
      });
      const lines = await read();
      expect(lines).toHaveLength(4);
      expect(lines.join("\n")).not.toContain(value.slice(0, 8));
      expect(lines[1]).toContain("./game -port 1");
      expect(lines[3]).toBe("ready");
    }
  });

  it("hides the running game's secret wherever else it stands, cut ones too", async () => {
    const read = await agent(planOf(script), {
      screen: `${value.slice(9)} -last\narg 3 is ${value}, ok\nargs:\n${args.join("\n")}\nnow ${value.slice(0, 11)}\n`,
      args: [["tmux", `new ${args.join(" ")}`], args],
    });
    const lines = await read();
    expect(lines[0]).toBe("[REDACTED] -last");
    expect(lines[1]).toBe("arg 3 is [REDACTED], ok");
    expect(lines.at(-1)).toBe("now [REDACTED]");
    expect(lines.join("\n")).not.toContain(value.slice(0, 8));
  });
});

it("keeps masking a password the game had before", async () => {
  const state = { screen: `old ${value}\n`, args: [argsOf(["-adminpassword", value])] };
  const read = await agent(planOf("pzserver"), state);
  await read();
  state.args = [["./game", "-adminpassword", "another-one-1"]];
  expect(await read()).toEqual(["old [REDACTED]"]);
});

it("takes no parameter and no short word for a secret", async () => {
  const read = await agent(planOf("pzserver"), {
    screen: "-batchmode and NOT are words\n",
    args: [["./game", "-nopassword", "-batchmode", "-adminpassword", "NOT", "SET"]],
  });
  expect(await read()).toEqual(["-batchmode and NOT are words"]);
});

it("works beside the agent's own RCON", () => {
  expect(renderNativeGameAgentScript(planOf("rustserver", true))).toContain(
    "withoutCutSecret(wholeLines(",
  );
});

it("is in the Docker agent too", () => {
  for (const script of [renderGameAgentScript(), renderNativeGameAgentScript()])
    expect(script).toContain(START_SECRETS);
});
