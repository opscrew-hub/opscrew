import { Readable } from "node:stream";
import { dockerClient } from "@opscrew/connector-docker";
import { FakeDocker, parseTar } from "@opscrew/connector-docker/testing";
import type {
  CommandResult,
  DockerTransport,
  RemoteExec,
  RemoteRunOptions,
} from "@opscrew/contracts";
import { OpsCrewError, Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { IMAGES } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";
import type { StorageLogin } from "./app-env";
import {
  dockerRclone,
  localRclone,
  RCLONE_LABEL,
  type RcloneRun,
  r2Remote,
  rcloneCommand,
  rcloneSize,
  s3Remote,
  sshRclone,
} from "./rclone";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const HOST = "203.0.113.10";
/** Whose rclone containers these are. */
const OWNER = "opscrew-shop";

function key(name: string): StorageLogin {
  return {
    accessKeyId: fakeSecret("aws-access-key-id", name),
    secretAccessKey: fakeSecret("aws-secret-access-key", name),
  };
}

/** A redactor that knows `keys`, as `requireStorageKey` registers them. */
function redactorOf(...keys: StorageLogin[]): Redactor {
  const redactor = new Redactor();
  for (const k of keys) {
    redactor.addLiteral(k.accessKeyId, "storage-key");
    redactor.addLiteral(k.secretAccessKey, "storage-key");
  }
  return redactor;
}

/** A shell that answers each command with `answer` and records it. */
function fakeRemote(answer: (command: string) => CommandResult) {
  const runs: { command: string; options: RemoteRunOptions | undefined }[] = [];
  const remote: RemoteExec = {
    host: HOST,
    run: async (command, options) => {
      runs.push({ command, options });
      return answer(command);
    },
  };
  return { remote, runs };
}

const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });

function copyRun(config: string[]): RcloneRun {
  return {
    args: ["copy", "a:shop-uploads", "b:shop-uploads", "--checksum", "--metadata"],
    config,
    timeoutMs: 60_000,
    what: "Copying the bucket shop-uploads",
    hint: "Run `opscrew cloudflare move` again.",
  };
}

async function caught(promise: Promise<unknown>): Promise<OpsCrewError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof OpsCrewError) return error;
    throw error;
  }
  throw new Error("expected a failure");
}

describe("rclone's remotes", () => {
  it("names R2's provider and the account's endpoint", () => {
    const k = key("r2");
    expect(r2Remote("a", ACCOUNT, k)).toEqual([
      "[a]",
      "type = s3",
      "provider = Cloudflare",
      `access_key_id = ${k.accessKeyId}`,
      `secret_access_key = ${k.secretAccessKey}`,
      `endpoint = https://${ACCOUNT}.r2.cloudflarestorage.com`,
      "region = auto",
      "no_check_bucket = true",
    ]);
  });

  it("keeps Hetzner's and Spaces' endpoints by region", () => {
    const k = key("s3");
    expect(s3Remote("old", { provider: "hetzner", region: "fsn1" }, k)).toContain(
      "endpoint = https://fsn1.your-objectstorage.com",
    );
    expect(s3Remote("new", { provider: "digitalocean", region: "fra1" }, k)).toContain(
      "provider = DigitalOcean",
    );
  });
});

describe("sshRclone", () => {
  it("runs the pinned image with the configuration on standard input only", async () => {
    const k = key("ssh");
    const { remote, runs } = fakeRemote(() => ok("done"));
    const out = await sshRclone(
      redactorOf(k),
      remote,
      "the app's server",
    )(copyRun(r2Remote("a", ACCOUNT, k)));
    expect(out).toBe("done");
    const [run] = runs;
    expect(run?.command).toBe(
      rcloneCommand(["copy", "a:shop-uploads", "b:shop-uploads", "--checksum", "--metadata"]),
    );
    expect(run?.command).toContain(
      `docker run -i --rm --tmpfs /tmp:mode=0700 --entrypoint sh ${IMAGES.rclone.ref} -c 'umask 077; cat >/tmp/r.conf; exec rclone --config /tmp/r.conf copy a:shop-uploads b:shop-uploads --checksum --metadata'`,
    );
    expect(run?.command).not.toContain(k.secretAccessKey);
    expect(run?.command).not.toContain(k.accessKeyId);
    expect(run?.options?.input).toContain(`secret_access_key = ${k.secretAccessKey}`);
    expect(run?.options?.timeoutMs).toBe(60_000);
  });

  it("stops with the end of rclone's output, redacted, the server in words", async () => {
    const k = key("ssh-fail");
    const { remote } = fakeRemote(() => ({
      exitCode: 1,
      stdout: "",
      stderr: `ERROR: denied for ${k.secretAccessKey} at ${HOST}`,
    }));
    const error = await caught(
      sshRclone(redactorOf(k), remote, "the app's server")(copyRun(r2Remote("a", ACCOUNT, k))),
    );
    expect(error.code).toBe("COMMAND_FAILED");
    expect(error.message).toBe(
      "Copying the bucket shop-uploads failed on the app's server: ERROR: denied for [REDACTED:storage-key] at the app's server",
    );
    expect(error.hint).toBe("Run `opscrew cloudflare move` again.");
  });

  it("says when rclone ran out of time", async () => {
    const { remote } = fakeRemote(() => ({
      exitCode: 124,
      stdout: "",
      stderr: "",
      timedOut: true,
    }));
    const error = await caught(
      sshRclone(new Redactor(), remote, "your server")(copyRun(r2Remote("a", ACCOUNT, key("t")))),
    );
    expect(error.message).toBe(
      "Copying the bucket shop-uploads failed on your server: it did not finish within 1 minute",
    );
  });
});

/**
 * A fake Docker host whose archive writes are kept (FakeDocker drops those outside a mount), each
 * with the container it went into, and whose rclone containers answer with `answer`. With
 * `hold.wait`, a container's wait ends only once it is stopped, as a run that never ends would;
 * with `hold.createMs`, creating a container takes that long.
 */
function rcloneDocker(
  answer: (cmd: readonly string[]) => { exitCode: number; stderr?: string },
  hold: { wait?: boolean; createMs?: number } = {},
) {
  const fake = new FakeDocker();
  const archives: { container: string; files: { name: string; mode: number; data: string }[] }[] =
    [];
  const stopped = new Map<string, () => void>();
  fake.onStart = (container) =>
    container.image === IMAGES.rclone.ref ? answer(container.cmd) : undefined;
  const transport: DockerTransport = {
    async request(request) {
      if (hold.createMs !== undefined && request.path.startsWith("/containers/create")) {
        await new Promise((resolve) => setTimeout(resolve, hold.createMs));
      }
      const call = /^\/containers\/([^/]+)\/(wait|stop)/.exec(request.path);
      if (hold.wait === true && call?.[2] === "wait") {
        await new Promise<void>((resolve) => stopped.set(call[1] ?? "", resolve));
      }
      if (call?.[2] === "stop") stopped.get(call[1] ?? "")?.();
      const put = /^\/containers\/([^/]+)\/archive/.exec(request.path);
      if (request.method === "PUT" && put !== null && request.body instanceof Readable) {
        const chunks: Buffer[] = [];
        for await (const chunk of request.body) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks);
        archives.push({
          container: put[1] ?? "",
          files: parseTar(body).map((entry) => ({
            name: entry.name,
            mode: entry.mode,
            data: entry.data?.toString("utf8") ?? "",
          })),
        });
        return fake.request({ ...request, body: Readable.from([body]) });
      }
      return fake.request(request);
    },
  };
  return { fake, archives, docker: dockerClient(transport) };
}

describe("dockerRclone", () => {
  it("writes the configuration through the archive API, never in the container's Env or Cmd, and removes the container", async () => {
    const k = key("docker");
    const seen: { env: string[]; cmd: string[] }[] = [];
    const { fake, archives, docker } = rcloneDocker(() => ({ exitCode: 0 }));
    const inner = fake.onStart;
    fake.onStart = (container) => {
      seen.push({ env: container.env, cmd: container.cmd });
      return inner?.(container);
    };
    await dockerRclone(
      redactorOf(k),
      docker,
      "your Portainer",
      OWNER,
    )(copyRun(r2Remote("b", ACCOUNT, k)));
    expect(seen).toEqual([
      {
        env: [],
        cmd: [
          "--config",
          "/tmp/r.conf",
          "copy",
          "a:shop-uploads",
          "b:shop-uploads",
          "--checksum",
          "--metadata",
        ],
      },
    ]);
    expect(archives).toHaveLength(1);
    const [file] = archives[0]?.files ?? [];
    expect(file?.name).toBe("tmp/r.conf");
    expect(file?.mode).toBe(0o600);
    expect(file?.data).toContain(`secret_access_key = ${k.secretAccessKey}`);
    expect(fake.containers.size).toBe(0);
    // The archive went in before the container started.
    const put = fake.calls.findIndex((call) => /^PUT \/containers\/[^/]+\/archive/.test(call));
    const start = fake.calls.findIndex((call) => /^POST \/containers\/[^/]+\/start/.test(call));
    expect(put).toBeGreaterThan(-1);
    expect(put).toBeLessThan(start);
  });

  it("stops with rclone's last words, redacted", async () => {
    const k = key("docker-fail");
    const { docker, fake } = rcloneDocker(() => ({
      exitCode: 1,
      stderr: `Failed to copy: AccessDenied for ${k.accessKeyId}`,
    }));
    const error = await caught(
      dockerRclone(
        redactorOf(k),
        docker,
        "your Portainer",
        OWNER,
      )(copyRun(r2Remote("a", ACCOUNT, k))),
    );
    expect(error.message).toBe(
      "Copying the bucket shop-uploads failed on your Portainer: Failed to copy: AccessDenied for [REDACTED:storage-key]",
    );
    expect(fake.containers.size).toBe(0);
  });

  it("says plainly that a container left behind holds the keys", async () => {
    const k = key("left");
    const { docker, fake } = rcloneDocker(() => ({ exitCode: 0 }));
    fake.fail("PUT", /\/archive/, 500, "disk full");
    fake.fail("DELETE", /^\/containers\//, 500, "busy");
    const error = await caught(
      dockerRclone(
        redactorOf(k),
        docker,
        "your Portainer",
        OWNER,
      )(copyRun(r2Remote("a", ACCOUNT, k))),
    );
    expect(error.message).toContain("Copying the bucket shop-uploads failed on your Portainer:");
    expect(error.message).toContain("which holds the buckets' keys.");
    expect(error.hint).toMatch(
      /^Remove it on the Docker host with `docker rm -f [0-9a-f]{12}` \(OpsCrew also removes it before its next rclone run there\)\. /,
    );
  });

  it("says when only the container's removal failed", async () => {
    const k = key("cleanup");
    const { docker, fake } = rcloneDocker(() => ({ exitCode: 0 }));
    fake.fail("DELETE", /^\/containers\//, 500, "busy");
    const error = await caught(
      dockerRclone(
        redactorOf(k),
        docker,
        "your Portainer",
        OWNER,
      )(copyRun(r2Remote("a", ACCOUNT, k))),
    );
    expect(error.message).toMatch(
      /^Copying the bucket shop-uploads on your Portainer: rclone ended, but its container [0-9a-f]{12} could not be removed: .*busy\. It holds the buckets' keys\.$/,
    );
  });

  it("labels its containers and removes those an earlier run left, which hold keys", async () => {
    const k = key("label");
    const { docker, fake } = rcloneDocker(() => ({ exitCode: 0 }));
    const labels: Record<string, string>[] = [];
    const inner = fake.onStart;
    fake.onStart = (container) => {
      labels.push(container.labels);
      return inner?.(container);
    };
    const left = (owner: string) => ({
      id: `left-${owner}`.padEnd(64, "0"),
      image: IMAGES.rclone.ref,
      cmd: [],
      env: [],
      labels: { [RCLONE_LABEL]: owner },
      binds: [],
      mounts: [],
      state: "exited" as const,
      exitCode: 0,
      stdout: "",
      stderr: "",
    });
    fake.containers.set(left(OWNER).id, left(OWNER));
    fake.containers.set(left("opscrew-other").id, left("opscrew-other"));
    await dockerRclone(
      redactorOf(k),
      docker,
      "your Portainer",
      OWNER,
    )(copyRun(r2Remote("a", ACCOUNT, k)));
    expect(labels).toEqual([{ [RCLONE_LABEL]: OWNER }]);
    // Another app's container stays.
    expect([...fake.containers.keys()]).toEqual([left("opscrew-other").id]);
  });

  it("stops a run that outlasts its time", async () => {
    const k = key("slow");
    const { docker, fake } = rcloneDocker(() => ({ exitCode: 0 }), { wait: true });
    const error = await caught(
      dockerRclone(
        redactorOf(k),
        docker,
        "your Portainer",
        OWNER,
      )({
        ...copyRun(r2Remote("a", ACCOUNT, k)),
        timeoutMs: 30,
      }),
    );
    expect(error.message).toBe(
      "Copying the bucket shop-uploads failed on your Portainer: it did not finish within 0 seconds",
    );
    expect(fake.calls.some((call) => /^POST \/containers\/[^/]+\/stop/.test(call))).toBe(true);
    expect(fake.containers.size).toBe(0);
  });

  it("never starts a container created after its time ran out, and removes it", async () => {
    const k = key("late");
    const { docker, fake, archives } = rcloneDocker(() => ({ exitCode: 0 }), { createMs: 80 });
    const error = await caught(
      dockerRclone(
        redactorOf(k),
        docker,
        "your Portainer",
        OWNER,
      )({
        ...copyRun(r2Remote("a", ACCOUNT, k)),
        timeoutMs: 20,
      }),
    );
    expect(error.message).toBe(
      "Copying the bucket shop-uploads failed on your Portainer: it did not finish within 0 seconds",
    );
    expect(fake.calls.some((call) => /^POST \/containers\/[^/]+\/start/.test(call))).toBe(false);
    // The keys never went in, and the container is gone.
    expect(archives).toEqual([]);
    expect(fake.containers.size).toBe(0);
  });
});

describe("rcloneSize", () => {
  it("reads rclone's size and count", async () => {
    const { remote, runs } = fakeRemote(() => ok('{"count":3,"bytes":33,"sizeless":0}'));
    const size = await rcloneSize(sshRclone(new Redactor(), remote, "your server"), {
      path: "a:shop-uploads",
      bucket: "shop-uploads",
      command: "opscrew cloudflare move",
      config: [],
      timeoutMs: 1000,
      what: "Measuring the bucket shop-uploads",
      hint: "",
    });
    expect(size).toEqual({ bytes: 33, count: 3 });
    expect(runs[0]?.command).toContain(
      "exec rclone --config /tmp/r.conf size --json a:shop-uploads'",
    );
  });

  it("stops when rclone says something else", async () => {
    const { remote } = fakeRemote(() => ok("not json"));
    const error = await caught(
      rcloneSize(sshRclone(new Redactor(), remote, "your server"), {
        path: "a:shop-uploads",
        bucket: "shop-uploads",
        command: "opscrew cloudflare move",
        config: [],
        timeoutMs: 1000,
        what: "Measuring the bucket shop-uploads",
        hint: "",
      }),
    );
    expect(error.message).toBe(
      "rclone did not say the size of the bucket shop-uploads. Nothing was changed.",
    );
    expect(error.hint).toBe("Run `opscrew cloudflare move` again.");
  });
});

describe("rclone's last lines", () => {
  it.each([
    ["whole", 0],
    ["without its first line", 1],
  ])("are taken after redaction, so no line of a private key is left: %s", async (_name, from) => {
    const key = fakeSecret("private-key-pem", "cut").split("\n").slice(from).join("\n");
    const { remote } = fakeRemote(() => ({
      exitCode: 1,
      stdout: "",
      stderr: `bad key:\n${key}\nstopped`,
    }));
    const error = await caught(sshRclone(new Redactor(), remote, "your server")(copyRun([])));
    expect(error.message).toContain("[REDACTED:p");
    for (const line of key.split("\n").slice(1, -1)) expect(error.message).not.toContain(line);
  });
});

describe("localRclone", () => {
  const login = key("local");
  const run: RcloneRun = {
    args: ["copy", "a:files", "b:files"],
    config: r2Remote("a", ACCOUNT, login),
    timeoutMs: 1000,
    what: "Copying the bucket files",
    hint: "Try again.",
  };

  it("gives the keys to rclone in its environment alone, without the user's own rclone settings", async () => {
    const calls: { command: string; args: readonly string[]; env: Record<string, unknown> }[] = [];
    const rclone = localRclone(
      redactorOf(login),
      {
        run: async (command, args, options) => {
          calls.push({ command, args, env: options?.env ?? {} });
          return { exitCode: 0, stdout: "done", stderr: "" };
        },
      },
      { PATH: "/bin", RCLONE_CONFIG: "/home/me/rclone.conf", RCLONE_CONFIG_B_TYPE: "local" },
      async (settings) => ({ command: "docker", prefix: ["run", ...Object.keys(settings)] }),
    );
    expect(await rclone(run)).toBe("done");
    const [call] = calls;
    expect(call?.command).toBe("docker");
    expect(call?.args.slice(-5)).toEqual(["--config", "", "copy", "a:files", "b:files"]);
    expect(call?.args).toContain("RCLONE_CONFIG_A_SECRET_ACCESS_KEY");
    expect(JSON.stringify(call?.args)).not.toContain(login.secretAccessKey);
    expect(call?.env).toMatchObject({
      PATH: "/bin",
      RCLONE_CONFIG_A_TYPE: "s3",
      RCLONE_CONFIG_A_SECRET_ACCESS_KEY: login.secretAccessKey,
    });
    expect(Object.keys(call?.env ?? {})).not.toContain("RCLONE_CONFIG");
    expect(Object.keys(call?.env ?? {})).not.toContain("RCLONE_CONFIG_B_TYPE");
  });

  it("says what failed, without a key", async () => {
    const rclone = localRclone(
      redactorOf(login),
      {
        run: async () => ({
          exitCode: 1,
          stdout: "",
          stderr: `AccessDenied ${login.secretAccessKey}`,
        }),
      },
      {},
      async () => ({ command: "rclone", prefix: [] }),
    );
    const error = await rclone(run).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "COMMAND_FAILED", hint: "Try again." });
    expect((error as OpsCrewError).message).toContain(
      "Copying the bucket files failed on this computer: AccessDenied",
    );
    expect((error as OpsCrewError).message).not.toContain(login.secretAccessKey);
  });
});
