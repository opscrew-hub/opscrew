/**
 * `opscrew mail test` against a real SMTP server (Mailpit) in a real container on the app's
 * network: the command OpsCrew runs on a server, over STARTTLS and over TLS from the start, with
 * the settings read from an env file as OpsCrew writes it.
 *
 * Gated: `OPSCREW_DOCKER_TESTS=1` with a running Docker daemon, on Linux. Runs on GitHub Actions
 * via `docker-tests.yml` (`-f package=@opscrew/agents -f files="src/mail/send-test.docker.test.ts"`).
 * The containers, the network and the images it built or pulled are removed in `afterAll`.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { appDir, IMAGES, shellQuote } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dotenvLine } from "../shared/app-env";
import { everythingShown, snapshotWorld, stagingPlan } from "../snapshot/__fixtures__/world";
import { testCertificates } from "./__fixtures__/smtp";
import { type MailTestOptions, sendMailTest } from "./send-test";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1"
    ? "set OPSCREW_DOCKER_TESTS=1 to run it"
    : process.platform !== "linux"
      ? "it runs the server's own shell command, on Linux"
      : undefined;
if (SKIP !== undefined) console.warn(`Skipping the mail test's Docker test: ${SKIP}.`);

const MINUTES = 60_000;
const SMTP_IMAGE =
  "axllent/mailpit:v1.35.1@sha256:1f1a10999bb1ff72519f4d2693b1e08d878dd90f3beeb6abb5ecf1889f960721";
const RUN = `opscrew-mail-${randomBytes(4).toString("hex")}-staging`;
const TRUSTING = `${RUN}-node`;
const NODE = IMAGES.nodeAlpine.ref;
const HOST = "smtp.shop.test";
const TO = "ana@example.com";
const FROM = "no-reply@shop.example.com";
const USER = "shop-mailer";
const PASS = fakeSecret("generic-password");

function exec(
  command: string,
  args: string[],
  o: { input?: string; timeoutMs?: number } = {},
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = execFile(
      command,
      args,
      { timeout: o.timeoutMs ?? 3 * MINUTES, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) =>
        resolve({
          exitCode: error === null ? 0 : typeof error.code === "number" ? error.code : 1,
          stdout,
          stderr,
        }),
    );
    // A command that stops before it reads its input closes the pipe.
    child.stdin?.on("error", () => {});
    child.stdin?.end(o.input ?? "");
  });
}

async function docker(...args: string[]): Promise<string> {
  const result = await exec("docker", args);
  if (result.exitCode !== 0) throw new Error(`docker ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
}
const hasImage = async (ref: string) =>
  (await exec("docker", ["image", "inspect", ref])).exitCode === 0;

/** A plan whose app has this run's name, so its network has too. */
function plan(): DeployPlan {
  const base = stagingPlan([]);
  return DeployPlanSchema.parse({ ...base, app: { ...base.app, name: RUN } });
}

describe.skipIf(SKIP !== undefined)("opscrew mail test with a real SMTP server", () => {
  let dir: string;
  const had: Record<string, boolean> = {};

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "opscrew-mail-"));
    for (const image of [SMTP_IMAGE, NODE]) had[image] = await hasImage(image);
    const { ca, cert, key } = testCertificates(HOST);
    for (const [name, text] of Object.entries({
      "ca.pem": ca,
      "cert.pem": cert,
      "key.pem": key,
      Dockerfile: `FROM ${NODE}\nCOPY ca.pem /ca.pem\nENV NODE_EXTRA_CA_CERTS=/ca.pem\n`,
    })) {
      await writeFile(join(dir, name), text);
    }
    await chmod(dir, 0o755);
    // The same image, which also trusts this run's certificate authority.
    await docker("build", "-q", "-t", TRUSTING, dir);
    await docker("network", "create", `${RUN}_internal`);
    for (const [name, flag] of [
      ["starttls", "--smtp-require-starttls"],
      ["implicit", "--smtp-require-tls"],
    ] as const) {
      await docker(
        ...["run", "-d", "--name", `${RUN}-${name}`, "--network", `${RUN}_internal`],
        ...["--network-alias", name === "starttls" ? HOST : `implicit.${HOST}`],
        ...["-v", `${dir}:/tls:ro`, "-e", `MP_SMTP_AUTH=${USER}:${PASS}`],
        ...[SMTP_IMAGE, "--smtp-tls-cert", "/tls/cert.pem", "--smtp-tls-key", "/tls/key.pem", flag],
      );
    }
    for (const name of ["starttls", "implicit"]) {
      const deadline = Date.now() + MINUTES;
      while ((await messages(name).catch(() => undefined)) === undefined) {
        if (Date.now() > deadline) throw new Error(`Mailpit (${name}) didn't start.`);
        await sleep(500);
      }
    }
  }, 10 * MINUTES);

  afterAll(async () => {
    if (SKIP !== undefined) return;
    await exec("docker", ["rm", "-f", "-v", `${RUN}-starttls`, `${RUN}-implicit`]);
    await exec("docker", ["network", "rm", `${RUN}_internal`]);
    await exec("docker", ["image", "rm", TRUSTING]);
    for (const image of [SMTP_IMAGE, NODE]) {
      if (had[image] === false) await exec("docker", ["image", "rm", image]);
    }
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }, 3 * MINUTES);

  /** The messages a server took, through its own web API. */
  async function messages(name: string) {
    const url = "http://127.0.0.1:8025/api/v1/messages";
    const text = await docker("exec", `${RUN}-${name}`, "wget", "-qO-", url);
    return (
      JSON.parse(text) as {
        messages: { From: { Address: string }; To: { Address: string }[]; Subject: string }[];
      }
    ).messages;
  }

  /** Runs `opscrew mail test` with this computer as the app's server. */
  async function send(
    o: {
      env?: Record<string, string>;
      tls?: MailTestOptions["tls"];
      image?: string;
      /** What the login can't open, as one that is only in the docker group can't. */
      locked?: "folder" | "file";
    } = {},
  ) {
    const app = plan();
    const env = {
      OTHER: "x",
      SMTP_HOST: HOST,
      SMTP_PORT: "1025",
      MAIL_FROM: `Shop <${FROM}>`,
      SMTP_USER: USER,
      SMTP_PASS: PASS,
      ...o.env,
    };
    const folder = join(dir, "app");
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder);
    await writeFile(
      join(folder, "app.env"),
      `${Object.entries(env)
        .map(([name, value]) => dotenvLine(name, value))
        .join("\n")}\n`,
    );
    if (o.locked === "file") await chmod(join(folder, "app.env"), 0);
    if (o.locked === "folder") await chmod(folder, 0);
    const world = await snapshotWorld(app);
    const remote = (host: string): RemoteExec => ({
      host,
      run: (command, options) => {
        const here = command
          .replaceAll(shellQuote(appDir(app)), shellQuote(folder))
          .replaceAll(NODE, o.image ?? TRUSTING);
        expect(here).toContain(folder);
        return exec("sh", ["-c", here], {
          ...(typeof options?.input === "string" ? { input: options.input } : {}),
          ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        });
      },
    });
    const result = await sendMailTest(world.deps, {
      to: TO,
      tls: o.tls ?? "starttls",
      variables: {
        host: "SMTP_HOST",
        port: "SMTP_PORT",
        from: "MAIL_FROM",
        username: "SMTP_USER",
        password: "SMTP_PASS",
      },
      services: { remote },
    });
    const shown = `${everythingShown(world)}${JSON.stringify(result)}`;
    for (const hidden of [TO, FROM, USER, PASS, HOST]) expect(shown).not.toContain(hidden);
    // Nothing of the test stays.
    expect(await docker("ps", "-aq", "--filter", `ancestor=${o.image ?? TRUSTING}`)).toBe("");
    return result;
  }

  it(
    "delivers one fixed email over STARTTLS and over TLS from the start",
    async () => {
      expect(await send()).toEqual({ stage: "send", ok: true, code: 250 });
      expect(await messages("starttls")).toEqual([
        expect.objectContaining({
          From: expect.objectContaining({ Address: FROM }),
          To: [expect.objectContaining({ Address: TO })],
          Subject: "Test email from OpsCrew",
        }),
      ]);
      // The certificate is for the other server's name, so the connection isn't safe.
      expect(await send({ tls: "implicit", env: { SMTP_HOST: `implicit.${HOST}` } })).toEqual({
        stage: "tls",
        ok: false,
      });
      expect(await messages("implicit")).toEqual([]);
      await docker("network", "disconnect", `${RUN}_internal`, `${RUN}-starttls`);
      await docker("network", "disconnect", `${RUN}_internal`, `${RUN}-implicit`);
      await docker("network", "connect", "--alias", HOST, `${RUN}_internal`, `${RUN}-implicit`);
      expect(await send({ tls: "implicit" })).toEqual({ stage: "send", ok: true, code: 250 });
      expect(await messages("implicit")).toHaveLength(1);
      await docker("network", "disconnect", `${RUN}_internal`, `${RUN}-implicit`);
      await docker("network", "connect", "--alias", HOST, `${RUN}_internal`, `${RUN}-starttls`);
    },
    5 * MINUTES,
  );

  it(
    "stops at the stage that fails, with the real server's code, and sends nothing",
    async () => {
      const before = (await messages("starttls")).length;
      expect(await send({ env: { SMTP_PASS: fakeSecret("generic-password", "wrong") } })).toEqual({
        stage: "auth",
        ok: false,
        code: 535,
      });
      expect(await send({ env: { SMTP_HOST: "nowhere.shop.test" } })).toEqual({
        stage: "dns",
        ok: false,
      });
      expect(await send({ env: { SMTP_PORT: "1" } })).toEqual({ stage: "connect", ok: false });
      expect(await messages("starttls")).toHaveLength(before);
    },
    5 * MINUTES,
  );

  it.skipIf(process.getuid?.() === 0)(
    "tells an env file its login can't read from one that isn't there",
    async () => {
      for (const locked of ["file", "folder"] as const) {
        const error = await send({ locked }).then(
          () => undefined,
          (e: Error) => e,
        );
        await chmod(join(dir, "app"), 0o700);
        expect(error?.message).toContain("can't read the app's env file, which is there");
      }
    },
    MINUTES,
  );

  it(
    "refuses a certificate nobody trusts in the image servers use, and removes that image again",
    async () => {
      const there = await hasImage(NODE);
      expect(await send({ image: NODE })).toEqual({ stage: "tls", ok: false });
      expect(await hasImage(NODE)).toBe(there);
    },
    5 * MINUTES,
  );
});
