import type { ApprovalRequest, CommandResult } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { localPlan } from "../localhost/__fixtures__/computer";
import { everythingShown, snapshotWorld, stagingPlan } from "../snapshot/__fixtures__/world";
import { portainerPlan, SERVER_IPV4 } from "../testing";
import { mailPlan } from "../testing/mail-server";
import {
  isMailTestRequest,
  type MailTestOptions,
  mailTestCommand,
  mailTestText,
  parseMailVariables,
  sendMailTest,
} from "./send-test";

const TO = "ana@example.com";
const VARIABLES = {
  host: "SMTP_HOST",
  port: "SMTP_PORT",
  from: "MAIL_FROM",
  username: "SMTP_USER",
  password: "SMTP_PASS",
};

/** A server that answers the test with `stdout`, and what it was asked to run. */
function server(stdout: string, exitCode = 0) {
  const ran: { host: string; command: string; input: string }[] = [];
  const remote = (host: string) => ({
    host,
    async run(command: string, options: { input?: string } = {}): Promise<CommandResult> {
      ran.push({ host, command, input: options.input ?? "" });
      return { exitCode, stdout, stderr: "" };
    },
  });
  return { ran, services: { remote } };
}

async function test(
  fake: ReturnType<typeof server>,
  o: { plan?: DeployPlan; answer?: () => boolean } & Partial<MailTestOptions> = {},
) {
  const { plan = stagingPlan([]), answer = () => true, ...options } = o;
  const world = await snapshotWorld(plan, { answer });
  const run = () =>
    sendMailTest(world.deps, {
      to: TO,
      tls: "starttls",
      variables: VARIABLES,
      services: fake.services,
      ...options,
    });
  return { world, run };
}

const failure = async (run: () => Promise<unknown>) =>
  run().then(
    () => {
      throw new Error("it did not stop");
    },
    (error: unknown) => error as Error & { code: string; hint?: string },
  );

describe("opscrew mail test's run", () => {
  it("sends after one approval bound to its hash, and says only the stage, ok and the code", async () => {
    const fake = server('{"stage":"send","ok":true,"code":250}\n');
    const { world, run } = await test(fake);
    expect(await run()).toEqual({ stage: "send", ok: true, code: 250 });
    expect(world.handler.requests).toHaveLength(1);
    const [request] = world.handler.requests;
    expect(request && isMailTestRequest(request)).toBe(true);
    expect(request?.details).toContain("SMTP_HOST, SMTP_PORT, MAIL_FROM, SMTP_USER and SMTP_PASS");
    expect(fake.ran).toHaveLength(1);
    expect(fake.ran[0]?.host).toBe(SERVER_IPV4);
    // The address goes to the container's standard input, never on a command line.
    expect(fake.ran[0]?.input).toContain(TO);
    expect(fake.ran[0]?.command).not.toContain(TO);
    const shown = everythingShown(world);
    expect(shown).not.toContain(TO);
    expect(shown).not.toContain(SERVER_IPV4);
    expect(world.deps.audit.entries.at(-1)).toMatchObject({
      kind: "remote-exec",
      action: "send a test email",
      detail: expect.stringContaining("stage send; ok; code 250"),
    });
  });

  it("never repeats what else the server prints", async () => {
    const secret = fakeSecret("generic-password");
    for (const stdout of [
      `535 ${secret} is not the password of ${TO}`,
      `{"stage":"auth","ok":false,"code":535,"text":"${secret} ${TO}"}`,
      `{"stage":"auth ${secret}","ok":false}`,
    ]) {
      const { world, run } = await test(server(stdout));
      const error = await failure(run);
      expect(error.code).toBe("COMMAND_FAILED");
      const shown = everythingShown(world, error);
      expect(shown).not.toContain(secret);
      expect(shown).not.toContain(TO);
    }
  });

  it("sends nothing when the approval is refused or --approve names another test", async () => {
    const fake = server('{"stage":"send","ok":true,"code":250}');
    const refused = await test(fake, { answer: () => false });
    expect((await failure(refused.run)).code).toBe("APPROVAL_REFUSED");
    const hash = refused.world.handler.requests[0]?.planHash ?? "";
    // The same test has the same hash; another address, encryption or variable has another one.
    const same = await test(fake, { approved: [hash], answer: () => false });
    expect((await failure(same.run)).code).toBe("APPROVAL_REFUSED");
    for (const other of [
      { to: "eve@example.com" },
      { tls: "implicit" as const },
      { variables: { ...VARIABLES, host: "OTHER_HOST" } },
    ]) {
      const { world, run } = await test(fake, { ...other, approved: [hash] });
      const error = await failure(run);
      expect(error.code).toBe("PLAN_HASH_MISMATCH");
      expect(world.handler.requests).toEqual([]);
      expect(error.message).not.toContain("example.com");
    }
    expect(fake.ran).toEqual([]);
  });

  it("names the app's own variables for settings that can't be used", async () => {
    const { run } = await test(server('{"settings":["host","password"]}'));
    const error = await failure(run);
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("SMTP_HOST and SMTP_PASS in the app's env file are empty");
  });

  it.each([
    [41, "env file isn't on its server"],
    [42, "network isn't on its server"],
    [43, "could not download the image"],
    [44, "can't read the app's env file, which is there"],
  ])("says what is missing on the server (exit %i)", async (exitCode, text) => {
    const { run } = await test(server("", exitCode));
    const error = await failure(run);
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(text);
    expect(error.message).toContain("Nothing was sent.");
  });

  it("refuses an app that isn't on a server, before anything is asked", async () => {
    const portainer = stagingPlan([], { base: portainerPlan({ deployed: true }) });
    for (const plan of [
      portainer,
      DeployPlanSchema.parse({ ...portainer, target: { ...portainer.target, swarm: true } }),
      localPlan({ environment: "staging" }),
      mailPlan(),
    ]) {
      const fake = server("");
      const { world, run } = await test(fake, { plan });
      expect((await failure(run)).code).toBe("PHASE_PRECONDITION");
      expect(world.handler.requests).toEqual([]);
      expect(fake.ran).toEqual([]);
    }
  });

  it.each(["ana", "ana@example.com\r\nBcc: eve@example.com", "<ana@example.com>", "a@b, c@d"])(
    "refuses %j as an address without repeating it",
    async (to) => {
      const fake = server("");
      const { run } = await test(fake, { to });
      const error = await failure(run);
      expect(error.code).toBe("INVALID_INPUT");
      expect(`${error.message} ${error.hint}`).not.toContain("ana");
      expect(fake.ran).toEqual([]);
    },
  );
});

describe("mailTestCommand", () => {
  const command = mailTestCommand(stagingPlan([]), VARIABLES);

  it("runs a locked-down container in the app's network and removes it", () => {
    for (const flag of [
      "docker run --rm -i",
      "--network 'shop-staging_internal'",
      "--read-only",
      "--cap-drop ALL",
      "--security-opt no-new-privileges",
      "--memory 64m",
      "--log-driver none",
    ]) {
      expect(command).toContain(flag);
    }
  });

  it("gives it only the named variables, by name, without a value on a command line", () => {
    const container = command.split("\n").find((line) => line.startsWith("docker run")) ?? "";
    expect([...container.matchAll(/ -e (\S+)/g)].map((match) => match[1])).toEqual([
      "MAIL_HOST",
      "MAIL_PORT",
      "MAIL_FROM",
      "MAIL_USERNAME",
      "MAIL_PASSWORD",
    ]);
    expect(command).not.toContain("--env-file");
  });

  it("leaves the login out when none is named", () => {
    const { username: _u, password: _p, ...open } = VARIABLES;
    expect(mailTestCommand(stagingPlan([]), open)).not.toContain("MAIL_USERNAME");
  });
});

describe("parseMailVariables", () => {
  it("reads each setting's variable, and takes a server without a login", () => {
    expect(
      parseMailVariables(
        "host=SMTP_HOST,port=SMTP_PORT, from=MAIL_FROM,username=SMTP_USER,password=SMTP_PASS",
      ),
    ).toEqual(VARIABLES);
    expect(parseMailVariables("host=H,port=P,from=F")).toEqual({ host: "H", port: "P", from: "F" });
  });

  it.each([
    "",
    "host=H,port=P",
    "host=H,port=P,from=F,username=U",
    "host=H,host=I,port=P,from=F",
    "host=H,port=P,from=F,to=T",
    "host=H,port=P,from=F,username=U,password=hunter-2",
    "host=H$(id),port=P,from=F",
  ])("refuses %j without repeating it", (text) => {
    try {
      parseMailVariables(text);
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({ code: "INVALID_INPUT" });
      expect((error as Error).message).not.toMatch(/hunter|\$\(/);
    }
  });
});

describe("isMailTestRequest", () => {
  const hash = "ab".repeat(32);
  const request: ApprovalRequest = {
    kind: "remote-exec",
    title: "Send one test email from shop in prod",
    details: `One container…\nPlan hash: ${hash}`,
    planHash: hash,
  };

  it("knows only a test email's approval bound to its hash", () => {
    expect(isMailTestRequest(request)).toBe(true);
    for (const other of [
      { title: "Run a command on shop" },
      { kind: "iac-apply" as const },
      { details: "One container…" },
      { allowDestroy: true },
      { confirmPhrase: "shop" },
    ]) {
      expect(isMailTestRequest({ ...request, ...other })).toBe(false);
    }
  });
});

describe("mailTestText", () => {
  it("says what a stage and its code mean", () => {
    expect(mailTestText({ stage: "send", ok: true, code: 250 })).toContain("took the test email");
    expect(mailTestText({ stage: "auth", ok: false, code: 535 })).toBe(
      "The test stopped at auth (code 535): the mail server refused the login.",
    );
    expect(mailTestText({ stage: "connect", ok: false })).toContain("doesn't answer at that port");
    expect(mailTestText({ stage: "send", ok: false })).toContain("it may have been delivered");
    expect(mailTestText({ stage: "send", ok: false, code: 550 })).toContain("didn't take");
  });
});
