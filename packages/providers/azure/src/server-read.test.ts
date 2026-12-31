/** What the app's own server at Azure is asked, and says (feature 110). */
import { execFileSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { createAzureConnector } from "./connector";
import { SERVER_READ_SCRIPT, serverSaid } from "./server-read";

const python = ["python3", "python"].find((name) => {
  try {
    execFileSync(name, ["-c", "import sys; sys.exit(sys.version_info < (3, 8))"]);
    return true;
  } catch {
    return false;
  }
});

const SERVER =
  "https://management.azure.com/subscriptions/sub-1/resourceGroups/rg-opscrew-shop-prod/providers/Microsoft.Compute/virtualMachines/opscrew-shop-prod";
const RESULT = "https://management.azure.com/subscriptions/sub-1/results/one";
interface Asked {
  commandId: string;
  script: string[];
  parameters: { name: string; value: string }[];
}
const part = (name: string, more: object = {}) => ({
  part: name,
  running: true,
  restarting: false,
  restarts: 0,
  ...more,
});
const written = (said: object) =>
  `Enable succeeded: \n[stdout]\nopscrew-read ${gzipSync(JSON.stringify({ parts: [], lines: [], more: false, ...said })).toString("base64")} end\n\n[stderr]\n`;

/** Azure with the app's server, whose script writes `message`, or which answers `refusal`. */
function azure(message: string, refusal?: { status: number; code: string; message: string }) {
  const asked: Asked[] = [];
  let polls = 0;
  const fetch: FetchLike = async (input, init) => {
    const url = String(input).split("?")[0];
    if (url === `${SERVER}/instanceView`) {
      return Response.json({ statuses: [{ code: "PowerState/running" }] });
    }
    if (url === `${SERVER}/runCommand`) {
      asked.push(JSON.parse(String(init?.body)) as Asked);
      if (refusal !== undefined) {
        const { status, ...error } = refusal;
        return Response.json({ error }, { status });
      }
      const headers = { location: RESULT, "azure-asyncoperation": `${RESULT}/status` };
      return new Response(null, { status: 202, headers });
    }
    expect(url).toBe(RESULT);
    polls += 1;
    return polls < 3
      ? new Response(null, { status: 202 })
      : Response.json({ value: [{ code: "ProvisioningState/succeeded", message }] });
  };
  const connector = createAzureConnector({
    fetch,
    env: { AZURE_SUBSCRIPTION_ID: "sub-1", AZURE_ACCESS_TOKEN: "t" },
    redactor: {
      addLiteral: () => undefined,
      redact: (text) => text.replaceAll("hunter2", "[REDACTED]"),
      redactDeep: (value) => value,
    },
    sleep: async () => undefined,
  });
  const app = { region: "westeurope", computeKind: "vm-compose" };
  const beside = { appName: "shop", environment: "prod", workers: ["mailer"], jobs: ["report"] };
  return {
    asked,
    logs: (more: object = {}) =>
      connector.readLogs({ ...app, logGroup: "opscrew-shop-prod", beside, ...more }),
    status: (more: object = beside) =>
      connector.readStatus({ ...app, appName: "shop", environment: "prod", ...more }),
  };
}

describe("the log lines of the app's server at Azure", () => {
  it("come from one fixed script, which gets what is asked for as its arguments", async () => {
    const lines = [["2026-12-26T10:00:00.1Z", "mailer", "the password is hunter2"]];
    const server = azure(written({ lines }));
    expect(await server.logs()).toEqual([
      {
        timestamp: "2026-12-26T10:00:00.1Z",
        stream: "mailer",
        message: "the password is [REDACTED]",
      },
    ]);
    await server.logs({ service: "mailer", limit: 50, since: new Date("2026-12-26T09:00:00Z") });
    await server.logs({ limit: 100_000 });
    const values = server.asked.map(({ parameters }) => parameters.map(({ value }) => value));
    expect(values).toEqual([
      ["app,mailer,cron", "100", "0"],
      ["mailer", "50", "1798275600"],
      ["app,mailer,cron", "1000", "0"],
    ]);
    for (const { commandId, script } of server.asked) {
      expect(commandId).toBe("RunShellScript");
      expect(script.join("\n")).toBe(SERVER_READ_SCRIPT);
    }
    await expect(server.logs({ service: "$(reboot)" })).rejects.toThrow("unknown name");
    expect(server.asked).toHaveLength(3);
  });

  it("only reads, and never the containers' settings", () => {
    const commands = [...SERVER_READ_SCRIPT.matchAll(/docker(?:\(|", )"(\w+)"/g)];
    expect(commands.map(([, command]) => command)).toEqual(["ps", "inspect", "logs"]);
    expect(SERVER_READ_SCRIPT).not.toMatch(/Env|[^P]open\(|\.write/);
  });

  it.skipIf(python === undefined)(
    "leave out the oldest lines when the tail may have started inside them",
    () => {
      const program = SERVER_READ_SCRIPT.split("<<'OPSCREW_READ'\n")[1]?.split("\nOPSCREW_READ")[0];
      const at = (second: number) => `2026-12-26T10:00:0${second}.000000001Z`;
      // Five entries, as many as are asked for, the last line two of them.
      const log = [
        `${at(1)} the end of a long line`,
        `${at(2)} two`,
        `${at(3)} three`,
        `${at(4)} four ${at(4)} more`,
      ];
      const fake = `
import json, subprocess
def run(command, **_):
    if command[1] == "ps": text = "one"
    else: text = json.dumps({"id": "one", "part": "app", "running": True, "restarting": False, "restarts": 0})
    return subprocess.CompletedProcess(command, 0, text, "")
subprocess.run = run
class Popen:
    def __init__(self, command, **_):
        assert command[command.index("--tail") + 1] == "5"
        self.stdout = [line + "\\n" for line in ${JSON.stringify(log)}]
    def __enter__(self): return self
    def __exit__(self, *_): pass
subprocess.Popen = Popen
`;
      const printed = execFileSync(python ?? "", ["-I", "-c", fake + program, "app", "3", "0"], {
        encoding: "utf8",
      });
      const said = serverSaid({ value: [{ message: printed }] });
      expect(said?.lines.map(([, , text]) => text.split(" ")[0])).toEqual(["three", "four"]);
    },
  );

  it("are not read while Azure runs another script there, which is said at once", async () => {
    const message = "Run command extension execution is in progress. Please wait for completion.";
    const busy = azure("", { status: 409, code: "Conflict", message });
    await expect(busy.logs()).rejects.toMatchObject({
      message: expect.stringMatching(/another one runs there now, such as a deploy.*nothing was/),
      hint: expect.stringContaining("again in some minutes"),
    });
    expect(busy.asked).toHaveLength(1);
    const code = "OperationNotAllowed";
    const off = azure("", { status: 409, code, message: "The VM is not running." });
    await expect(off.logs()).rejects.toMatchObject({
      hint: expect.stringContaining("opscrew start"),
    });
  });

  it("are an error when the script didn't finish", async () => {
    for (const message of ["Enable succeeded: \n[stdout]\n\n[stderr]\n", "opscrew-read eHg= end"]) {
      await expect(azure(message).logs()).rejects.toThrow("didn't say what its containers do");
    }
  });
});

describe("the status of the workers and jobs on the app's server at Azure", () => {
  it("is what the server says of their containers", async () => {
    const good = azure(written({ parts: [part("mailer"), part("mailer"), part("cron")] }));
    expect(await good.status()).toMatchObject({
      healthy: true,
      services: [
        { name: "mailer", status: "Running", detail: "2 of 2 copies run" },
        { name: "cron", service: "scheduled jobs", status: "Running" },
      ],
    });
    expect(good.asked[0]?.parameters.map(({ value }) => value)).toEqual(["mailer,cron", "0", "0"]);
    const bad = azure(written({ parts: [part("mailer", { restarting: true, restarts: 7 })] }));
    expect(await bad.status()).toMatchObject({
      healthy: false,
      services: [
        { status: "Not running", detail: "0 of 1 copy runs, restarted 7 times since its deploy" },
        { status: "MISSING" },
      ],
    });
  });

  it("isn't known, and not healthy, when the server didn't answer", async () => {
    const busy = azure("", { status: 409, code: "Conflict", message: "in progress" });
    expect(await busy.status()).toMatchObject({
      healthy: false,
      services: [{ status: "not known", detail: expect.stringContaining("a deploy") }, {}],
    });
  });

  it("asks nothing of a server without them", async () => {
    const alone = azure("");
    expect(await alone.status({})).toMatchObject({ healthy: true, services: [] });
    expect(alone.asked).toEqual([]);
  });
});
