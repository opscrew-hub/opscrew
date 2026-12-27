import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import { fakeToken } from "@opscrew/core/testing";
import { renderStorageEdge } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";
import { buildAppEnvironment, serviceEnvFiles } from "../provision/secrets";
import { updateServerAddresses } from "../shared/server-record";
import { createTestPhaseDeps, type TestPhaseDeps } from "../testing";
import { FILES_HOST, FILES_KNOWN_HOSTS, linksPlan } from "./__fixtures__/plans";
import { LINK_KEYS_FILE, linkKeysText, writeLinkKeys } from "./keys-file";
import { ensureStorageValues, storageServerValues } from "./values";

/** A remote shell that records each command, its host and its standard input. */
function fakeRemote(exitCode = 0) {
  const calls: { host: string; command: string; input: string }[] = [];
  const remote = (host: string): RemoteExec => ({
    host,
    async run(command, options) {
      calls.push({ host, command, input: String(options?.input ?? "") });
      return { exitCode, stdout: "", stderr: "" };
    },
  });
  return { calls, remote };
}

/** Deps that know how to log in to the storage server `files` the user owns. */
async function filesDeps(): Promise<TestPhaseDeps> {
  const deps = await createTestPhaseDeps();
  await updateServerAddresses(deps.paths, (current) => ({
    ...current,
    ownServers: { files: { host: FILES_HOST, port: 22, user: "root", agent: true } },
  }));
  return deps;
}

const NEW = fakeToken("{{hex:64}}", "new key");
const OLD = fakeToken("{{hex:64}}", "old key");

describe("the links' keys file", () => {
  it("is a line for each key, with an old key's end", () => {
    expect(
      linkKeysText([
        { id: "k2", secret: NEW },
        { id: "k1", secret: OLD, until: 1767225600 },
      ]),
    ).toBe(`k2 ${NEW}\nk1 ${OLD} 1767225600\n`);
  });

  it("is written over the login from standard input, under a lock, umask 077, through a temporary file and a rename", async () => {
    const deps = await filesDeps();
    const { calls, remote } = fakeRemote();
    const lines = [
      { id: "k2", secret: NEW },
      { id: "k1", secret: OLD, until: 1767225600 },
    ];
    await writeLinkKeys(deps, linksPlan(), lines, { remote });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.host).toBe(FILES_HOST);
    expect(call?.input).toBe(linkKeysText(lines));
    expect(call?.command).toBe(
      [
        "set -eu",
        "umask 077",
        "(",
        "  flock 9",
        "  rm -f '/srv/storage-edge/keys/links.keys.new'",
        "  cat > '/srv/storage-edge/keys/links.keys.new'",
        "  mv -f '/srv/storage-edge/keys/links.keys.new' '/srv/storage-edge/keys/links.keys'",
        ") 9> '/srv/storage-edge/keys/.lock'",
      ].join("\n"),
    );
    expect(LINK_KEYS_FILE).toBe("/srv/storage-edge/keys/links.keys");
    for (const secret of [NEW, OLD]) expect(call?.command).not.toContain(secret);
    expect(deps.audit.entries).toEqual([
      expect.objectContaining({
        kind: "remote-exec",
        action: "write the storage links' keys",
        target: "server files",
        detail: "/srv/storage-edge/keys/links.keys with keys k2, k1: done",
      }),
    ]);
  });

  it("connects as deploy with the project's deploy key on an own server, not the admin login", async () => {
    const deps = await filesDeps();
    await mkdir(dirname(deps.paths.files.deployKey), { recursive: true });
    await writeFile(deps.paths.files.deployKey, "the deploy key");
    await writeFile(deps.paths.files.knownHosts, FILES_KNOWN_HOSTS);
    const calls: { command: string; args: readonly string[]; input?: string }[] = [];
    const runnerDeps = {
      ...deps,
      runner: {
        async run(command: string, args: readonly string[], options?: { input?: string | Buffer }) {
          calls.push({ command, args, input: options?.input?.toString() });
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    };
    const lines = [{ id: "k1", secret: NEW }];
    await writeLinkKeys(runnerDeps, linksPlan(), lines);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.command).toBe("ssh");
    expect(call?.args).toContain(`deploy@${FILES_HOST}`);
    expect(call?.args).not.toContain(`root@${FILES_HOST}`);
    const keyIndex = call?.args.indexOf("-i") ?? -1;
    expect(keyIndex).toBeGreaterThan(-1);
    expect(call?.args[keyIndex + 1]).toBe(deps.paths.files.deployKey);
    expect(call?.input).toContain(linkKeysText(lines));
  });

  it("stops in plain words when the server didn't write it", async () => {
    const deps = await filesDeps();
    const { remote } = fakeRemote(1);
    await expect(
      writeLinkKeys(deps, linksPlan(), [{ id: "k1", secret: NEW }], { remote }),
    ).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message:
        "OpsCrew could not write the keys of the app's signed links on server files (exit code 1).",
    });
  });
});

/** Every file under `dir`, with its path, except those in the folder `except`. */
async function filesUnder(dir: string, except: string): Promise<[string, string][]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => !path.startsWith(except));
  return Promise.all(files.map(async (path) => [path, await readFile(path, "utf8")] as const));
}

describe("SC-7606: the storage server's secrets stay out of OpsCrew's outputs", () => {
  it("are in no report, audit entry, rendered file or remote command", async () => {
    const deps = await filesDeps();
    const plan = linksPlan();
    const secret = fakeToken("{{hex:64}}", "sc-7606");
    const generated = await ensureStorageValues(deps, (size) =>
      size === 32 ? Buffer.from(secret, "hex") : Buffer.alloc(size, 3),
    );
    const storageServer = storageServerValues(plan, generated, {
      port: 22,
      knownHosts: FILES_KNOWN_HOSTS,
    });
    const environment = await buildAppEnvironment(deps, plan, {}, undefined, { storageServer });
    const { calls, remote } = fakeRemote();
    await writeLinkKeys(deps, plan, [{ id: "k1", secret: generated.secret }], { remote });

    const searched = [
      ["the reporter", deps.reporter.text()],
      ["the audit", JSON.stringify(deps.audit.entries)],
      ...calls.map((call) => ["a remote command", call.command]),
      ...renderStorageEdge({
        app: plan.app.name,
        hostname: "storage.shop.example.com",
        root: "/mnt/files",
        gid: 990,
        deployUid: 1000,
        deployGid: 1000,
        kind: "sftp-links",
      }).map(({ path, content }) => [path, content]),
      ...Object.entries(serviceEnvFiles(plan, environment)),
      // Every file in the project, outside OpsCrew's private home (the generated values).
      ...(await filesUnder(deps.paths.root, deps.env.OPSCREW_HOME as string)),
    ];
    expect(searched.length).toBeGreaterThan(5);
    const privateKeyBody = generated.sftpPrivateKey.split("\n")[2] as string;
    for (const [where, text] of searched) {
      for (const value of [generated.secret, generated.sftpPrivateKey, privateKeyBody]) {
        expect({ where, found: (text as string).includes(value) }).toEqual({ where, found: false });
      }
    }
    // They are where they belong: the keys file's input, and the app's values.
    expect(calls[0]?.input).toBe(`k1 ${generated.secret}\n`);
    expect(environment.values.app.STORAGE_SIGNING_SECRET).toBe(generated.secret);
  });
});
