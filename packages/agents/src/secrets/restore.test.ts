import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  agePostQuantumAvailable,
  generateAgeIdentity,
  NodeCommandRunner,
  sha256Hex,
  sopsEncrypt,
} from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { LOCAL_TOOLS } from "@opscrew/iac-templates";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readReportKey } from "../check/key";
import { planProvisionUptime, provisionUptime, readUptimeRecord } from "../check/uptime";
import {
  FakeReportServer,
  fakeUptimeAccount,
  reportServices,
  uptimePlan,
  WEBHOOK_URL,
} from "../check/uptime.fakes";
import { recordServerAddress } from "../shared/server-record";
import { SERVER_IPV4, testPlan } from "../testing";
import { writeAppValues } from "../values/record";
import { FAKE_SOPS } from "./__fixtures__/fake-sops";
import {
  exposed,
  provisionedFiles,
  readLocal,
  recoveryWorld,
  setFolder,
  VALUES,
  writeLocal,
  writeRepositoryFiles,
} from "./__fixtures__/world";
import { refreshRecoveryCopy } from "./copy";
import { localPath } from "./files";
import { restoreRecoveryCopy } from "./restore";

/** The Node.js 22 path: while `forced` is set, it stands in for core's probe. */
const probe = vi.hoisted(() => ({ forced: undefined as boolean | undefined }));
vi.mock("@opscrew/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@opscrew/core")>();
  return {
    ...actual,
    agePostQuantumAvailable: () => probe.forced ?? actual.agePostQuantumAvailable(),
  };
});

const PLAN = { app: { name: "shop" } } as const;
const POSIX = process.platform !== "win32";
const PATHS = Object.keys(provisionedFiles());

async function failure(
  promise: Promise<unknown>,
): Promise<{ code: string; message: string; hint?: string }> {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; message: string; hint?: string };
  }
  throw new Error("expected a failure");
}

/**
 * A copy made on one computer, and a fresh clone of its repository on another: the copy and its
 * rule, nothing of OpsCrew's local files. Both share the fake sops (its "crypto").
 */
async function newComputer(
  options: { runner?: NodeCommandRunner; env?: Record<string, string | undefined> } = {},
) {
  const first = await recoveryWorld(options);
  await writeLocal(first.deps, provisionedFiles());
  const keyFile = join(first.keys, "age-key.txt");
  const made = await refreshRecoveryCopy(first.deps, PLAN, {
    repositoryPrivate: async () => true,
    keyOut: async () => keyFile,
  });
  if (!made.changed) throw new Error(`no copy: ${made.warning}`);
  const second = await recoveryWorld({ ...options, sops: first.sops });
  await writeRepositoryFiles(second.root, made.repositoryFiles);
  return { ...second, keyText: await readFile(keyFile, "utf8") };
}

describe("restoreRecoveryCopy", () => {
  it("rebuilds this computer's files with their modes, and the next refresh changes nothing (FR-1413)", async () => {
    const { deps, keyText, sops } = await newComputer();
    const result = await restoreRecoveryCopy(deps, { identity: keyText });
    expect(result).toEqual({ restored: [...PATHS].sort() });
    expect(await readLocal(deps, PATHS)).toEqual(provisionedFiles());
    if (POSIX) {
      for (const path of PATHS) {
        const mode = (await stat(localPath(deps.paths, path))).mode & 0o777;
        expect([path, mode]).toEqual([path, path === "state/server.json" ? 0o644 : 0o600]);
      }
    }
    // The identity reached sops only in SOPS_AGE_KEY, the copy only on stdin.
    const decrypt = sops.calls.find((call) => call.args[0] === "decrypt");
    const identity = keyText.split("\n")[2] as string;
    expect(decrypt?.env?.SOPS_AGE_KEY).toBe(identity);
    expect(JSON.stringify(decrypt?.args)).not.toContain(identity);
    // .opscrew/ gets its .gitignore, so the restored state is never committed by accident.
    expect(await readFile(join(deps.paths.stateDir, ".gitignore"), "utf8")).toBe("*\n");

    expect(await refreshRecoveryCopy(deps, PLAN)).toEqual({ changed: false });
    // Nothing is written again when it would not change.
    const dates = join(deps.paths.projectHomeDir, "secret_dates.json");
    const stored = {
      OPSCREW_APP_ENV: { updatedAt: "2026-10-11T13:00:01Z", sha256: "a".repeat(64) },
    };
    await writeFile(dates, JSON.stringify({ "acme/shop": stored }));
    expect(await restoreRecoveryCopy(deps, { identity: keyText })).toEqual({ restored: [] });
    // A copy without dates: its values are the current ones, whoever stored them last (#580).
    await expect(stat(dates)).rejects.toThrow("ENOENT");

    const shown = await exposed(deps, result);
    for (const secret of [
      identity,
      ...Object.values(provisionedFiles()),
      ...Object.values(VALUES),
    ]) {
      expect(shown).not.toContain(secret.trim());
    }
    const redacted = deps.redactor.redact(`${VALUES.db} ${VALUES.redis} ${identity}`);
    for (const secret of [VALUES.db, VALUES.redis, identity]) {
      expect(redacted).not.toContain(secret);
    }
  });

  it("brings back the uptime report's key and record: the next provision asks for no webhook and writes no secret (046)", async () => {
    const plan = uptimePlan("cloudflare");
    const github = async () => ({ owner: "acme", repo: "shop" });
    const command = "opscrew provision";
    const { client } = fakeUptimeAccount();
    const services = { sharedCloudflare: client, ...reportServices(new FakeReportServer()) };
    // The first computer provisions the Worker's entry, its server's report and the copy.
    const first = await recoveryWorld({ env: { OPSCREW_CHECK_WEBHOOK: WEBHOOK_URL } });
    // The server record is the real one provision writes (the fixture's is a stand-in).
    const { "state/server.json": _server, ...files } = provisionedFiles();
    await writeLocal(first.deps, files);
    await writeArtifact("plan", first.deps.paths.files.plan, plan);
    await recordServerAddress(first.deps.paths, { ipv4: SERVER_IPV4 });
    const step = await planProvisionUptime(first.deps, {
      plan,
      github,
      services,
      command,
      ask: false,
    });
    await provisionUptime(first.deps, step, { command, phase: "provision" });
    const key = await readReportKey(first.deps.paths, first.deps.redactor);
    const record = await readUptimeRecord(first.deps.paths);
    expect(record?.reportKey).toBe(key?.sha256);
    const keyFile = join(first.keys, "age-key.txt");
    const made = await refreshRecoveryCopy(first.deps, PLAN, {
      repositoryPrivate: async () => true,
      keyOut: async () => keyFile,
    });
    if (!made.changed) throw new Error(`no copy: ${made.warning}`);

    // A new computer restores both.
    const second = await recoveryWorld({ sops: first.sops, interactive: true });
    await writeRepositoryFiles(second.root, made.repositoryFiles);
    const result = await restoreRecoveryCopy(second.deps, {
      identity: await readFile(keyFile, "utf8"),
    });
    expect(result.restored).toEqual(
      expect.arrayContaining(["home/uptime_report_key", "state/uptime.json"]),
    );
    expect(await readReportKey(second.deps.paths, second.deps.redactor)).toEqual(key);
    expect(await readUptimeRecord(second.deps.paths)).toEqual(record);
    if (POSIX) {
      const mode = (await stat(localPath(second.deps.paths, "home/uptime_report_key"))).mode;
      expect(mode & 0o777).toBe(0o600);
    }

    // Its provision keeps the Worker's secret: nothing is asked, and nothing in Cloudflare changes.
    await writeArtifact("plan", second.deps.paths.files.plan, plan);
    const asked: string[] = [];
    const again = await planProvisionUptime(second.deps, {
      plan,
      github,
      services: {
        ...services,
        askCheckWebhook: async (question) => {
          asked.push(question.prompt);
          return WEBHOOK_URL;
        },
      },
      command,
      ask: true,
    });
    expect(asked).toEqual([]);
    expect(again?.plan.changes).toEqual([]);
  });

  it("keeps a mapped service host readable in its output and still masks a mapped password (071)", async () => {
    const password = fakeSecret("generic-password", "mapped");
    const first = await recoveryWorld();
    await writeAppValues(
      first.deps,
      { app: { env: [] } },
      { app: { WORDPRESS_DB_HOST: "db-pooler", WORDPRESS_DB_PASSWORD: password }, build: {} },
    );
    const keyFile = join(first.keys, "age-key.txt");
    const made = await refreshRecoveryCopy(first.deps, PLAN, {
      repositoryPrivate: async () => true,
      keyOut: async () => keyFile,
    });
    if (!made.changed) throw new Error(`no copy: ${made.warning}`);

    // A clone on another computer: the plan maps the database's host and password to the app's names.
    const second = await recoveryWorld({ sops: first.sops });
    await writeRepositoryFiles(second.root, made.repositoryFiles);
    const base = testPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      services: base.services.map((service) =>
        service.kind === "postgres"
          ? {
              ...service,
              variables: { host: "WORDPRESS_DB_HOST", password: "WORDPRESS_DB_PASSWORD" },
            }
          : service,
      ),
    });
    await writeArtifact("plan", second.deps.paths.files.plan, plan);
    const result = await restoreRecoveryCopy(second.deps, {
      identity: await readFile(keyFile, "utf8"),
    });
    expect(result.restored).toContain("home/app_values.json");
    expect(second.deps.redactor.redact("the host is db-pooler")).toBe("the host is db-pooler");
    expect(second.deps.redactor.redact(`x ${password} y`)).not.toContain(password);
  });

  it("a wrong key, or text that is no key, writes nothing", async () => {
    const { deps } = await newComputer();
    const wrong = await failure(
      restoreRecoveryCopy(deps, { identity: generateAgeIdentity().identity }),
    );
    expect(wrong.code).toBe("SECRETS_KEY_REJECTED");
    const notKey = await failure(restoreRecoveryCopy(deps, { identity: "my password" }));
    expect(notKey.code).toBe("INVALID_INPUT");
    expect(await readLocal(deps, PATHS)).toEqual(
      Object.fromEntries(PATHS.map((p) => [p, undefined])),
    );
    await expect(stat(join(deps.paths.stateDir, "recovery.json"))).rejects.toThrow();
  });

  it("a differing local file stops before any write, by path and value name; use-copy and keep-local decide (FR-1417)", async () => {
    const { deps, keyText } = await newComputer();
    const mine = JSON.stringify({
      dbPassword: VALUES.db,
      env: { SECRET_KEY_BASE: "FAKE-a-newer-secret-key-base" },
      services: { redis: { password: VALUES.redis }, valkey: { password: "FAKE-valkey-pass" } },
    });
    await writeLocal(deps, {
      "home/generated_values.json": mine,
      "state/server.json": '{"ipv4":"203.0.113.11"}\n',
      "home/deploy_key.pub": provisionedFiles()["home/deploy_key.pub"] as string,
    });

    const stopped = await restoreRecoveryCopy(deps, { identity: keyText });
    expect(stopped).toEqual({
      restored: [],
      conflicts: {
        paths: ["home/generated_values.json", "state/server.json"],
        values: ["env.SECRET_KEY_BASE", "services.valkey.password"],
      },
    });
    // Nothing written, not even the files that were missing.
    expect((await readLocal(deps, ["home/deploy_key"]))["home/deploy_key"]).toBeUndefined();
    expect(JSON.stringify(stopped)).not.toContain(VALUES.db);
    expect(JSON.stringify(stopped)).not.toContain("FAKE-a-newer-secret-key-base");

    const kept = await restoreRecoveryCopy(deps, { identity: keyText, onConflict: "keep-local" });
    expect(kept.restored).toEqual([
      "home/deploy_key",
      "home/state_passphrase",
      "state/tfstate/prod.tfstate",
    ]);
    expect(
      (await readLocal(deps, ["home/generated_values.json"]))["home/generated_values.json"],
    ).toBe(mine);
    // The kept values now differ from the copy, so the next refresh makes a new copy.
    expect((await refreshRecoveryCopy(deps, PLAN)).changed).toBe(true);

    const fresh = await newComputer();
    await writeLocal(fresh.deps, { "home/generated_values.json": mine });
    const used = await restoreRecoveryCopy(fresh.deps, {
      identity: fresh.keyText,
      onConflict: "use-copy",
    });
    expect(used.restored).toContain("home/generated_values.json");
    expect(await readLocal(fresh.deps, PATHS)).toEqual(provisionedFiles());
  });

  it("refuses a copy with any path outside the list, before writing anything", async () => {
    const { deps, sops } = await recoveryWorld();
    const key = generateAgeIdentity();
    for (const bad of ["home/../escape", "/etc/cron.d/x", "C:/x", "state/plans/p.json"]) {
      const copy = await sopsEncrypt(
        FAKE_SOPS,
        {
          plaintext: JSON.stringify({ files: { "home/deploy_key": "FAKE\n", [bad]: "x\n" } }),
          recipients: [key.recipient],
          filename: "opscrew/secrets.sops.json",
        },
        { exec: sops.runner(deps.runner), redactor: deps.redactor, env: {} },
      );
      await writeRepositoryFiles(deps.paths.root, [
        { path: "opscrew/secrets.sops.json", content: copy, kind: "doc" },
      ]);
      const error = await failure(restoreRecoveryCopy(deps, { identity: key.identity }));
      expect(error.code).toBe("INVALID_INPUT");
      expect(error.message).toContain(bad);
    }
    expect((await readLocal(deps, ["home/deploy_key"]))["home/deploy_key"]).toBeUndefined();
  });

  it("restores from another copy file, such as the folder copy, with the same checks and conflict rules", async () => {
    const first = await recoveryWorld();
    await writeLocal(first.deps, provisionedFiles());
    await setFolder(first.deps, join(first.keys, "copies"));
    const keyFile = join(first.keys, "age-key.txt");
    const made = await refreshRecoveryCopy(first.deps, PLAN, {
      repositoryPrivate: async () => false,
      keyOut: async () => keyFile,
    });
    if (!made.changed || made.folderCopy === undefined) throw new Error("no folder copy");
    const keyText = await readFile(keyFile, "utf8");

    // Another computer: no copy in the repository, only the folder copy.
    const second = await recoveryWorld({ sops: first.sops });
    expect((await failure(restoreRecoveryCopy(second.deps, { identity: keyText }))).code).toBe(
      "PHASE_PRECONDITION",
    );
    const missing = await failure(
      restoreRecoveryCopy(second.deps, { identity: keyText, from: join(second.keys, "none.json") }),
    );
    expect(missing.code).toBe("INVALID_INPUT");
    expect(missing.message).toBe(`There is no recovery copy at ${join(second.keys, "none.json")}.`);

    await writeLocal(second.deps, { "state/server.json": '{"ipv4":"203.0.113.11"}\n' });
    const stopped = await restoreRecoveryCopy(second.deps, {
      identity: keyText,
      from: made.folderCopy,
    });
    expect(stopped).toEqual({
      restored: [],
      conflicts: { paths: ["state/server.json"], values: [] },
    });
    const used = await restoreRecoveryCopy(second.deps, {
      identity: keyText,
      from: made.folderCopy,
      onConflict: "use-copy",
    });
    expect(used.restored).toEqual([...PATHS].sort());
    expect(await readLocal(second.deps, PATHS)).toEqual(provisionedFiles());
    expect(
      (
        await failure(
          restoreRecoveryCopy(second.deps, {
            identity: generateAgeIdentity().identity,
            from: made.folderCopy,
          }),
        )
      ).code,
    ).toBe("SECRETS_KEY_REJECTED");
  });

  it("without a copy in this checkout, says where to get one", async () => {
    const { deps } = await recoveryWorld();
    const error = await failure(
      restoreRecoveryCopy(deps, { identity: generateAgeIdentity().identity }),
    );
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("no recovery copy (opscrew/secrets.sops.json)");
  });
});

const NO_PQ = !agePostQuantumAvailable();
type AgeKey = ReturnType<typeof generateAgeIdentity>;

/** age-keygen's key file text holding `keys`, each with its comment lines. */
function keyFileText(keys: readonly AgeKey[], eol = "\n"): string {
  const lines = keys.flatMap((key) => [
    "# created: 2026-12-10T10:00:00Z",
    `# public key: ${key.recipient}`,
    key.identity,
  ]);
  return `${lines.join(eol)}${eol}`;
}

/** The identity lines of a key text. */
function ageLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("AGE-SECRET-KEY-"))
    .map((line) => line.trim());
}

/**
 * A copy the fake sops sealed to the user's own `recipient`; `clone()` gives a fresh clone of its
 * repository on another computer.
 */
async function sealedCopy(recipient: string) {
  const first = await recoveryWorld();
  await writeLocal(first.deps, provisionedFiles());
  const made = await refreshRecoveryCopy(first.deps, PLAN, {
    repositoryPrivate: async () => true,
    recipient: async () => recipient,
  });
  if (!made.changed) throw new Error(`no copy: ${made.warning}`);
  return {
    sops: first.sops,
    clone: async () => {
      const second = await recoveryWorld({ sops: first.sops });
      await writeRepositoryFiles(second.root, made.repositoryFiles);
      return second;
    },
  };
}

describe("restoreRecoveryCopy with either kind of key (078)", () => {
  afterEach(() => {
    probe.forced = undefined;
  });

  it.skipIf(NO_PQ)(
    "opens a post-quantum copy with its key file, the key alone and a file of both keys, and a legacy copy with that file (needs Node.js 24.15 or later)",
    async () => {
      const legacy = generateAgeIdentity(undefined, { postQuantum: false });
      const hybrid = generateAgeIdentity(undefined, { postQuantum: true });
      const both = keyFileText([legacy, hybrid], "\r\n");
      const copies = [
        { copy: await sealedCopy(hybrid.recipient), key: keyFileText([hybrid]) },
        // `--from-env`'s text: the key alone.
        { copy: await sealedCopy(hybrid.recipient), key: `${hybrid.identity}\n` },
        { copy: await sealedCopy(hybrid.recipient), key: both },
        { copy: await sealedCopy(legacy.recipient), key: both },
      ];
      for (const { copy, key } of copies) {
        const { deps } = await copy.clone();
        expect(await restoreRecoveryCopy(deps, { identity: key })).toEqual({
          restored: [...PATHS].sort(),
        });
        expect(await readLocal(deps, PATHS)).toEqual(provisionedFiles());
        const redacted = deps.redactor.redact(`${legacy.identity} ${hybrid.identity}`);
        for (const identity of ageLines(key)) expect(redacted).not.toContain(identity);
      }
      // Every identity reaches sops, one per line, and no comment.
      const decrypt = copies[2]?.copy.sops.calls.find((call) => call.args[0] === "decrypt");
      expect(decrypt?.env?.SOPS_AGE_KEY).toBe(`${legacy.identity}\n${hybrid.identity}`);
    },
  );

  it.skipIf(NO_PQ)(
    "on a Node.js that can't derive a post-quantum key, still hands it to sops, which opens the copy (needs Node.js 24.15 or later to make the key)",
    async () => {
      const legacy = generateAgeIdentity(undefined, { postQuantum: false });
      const hybrid = generateAgeIdentity(undefined, { postQuantum: true });
      const copy = await sealedCopy(hybrid.recipient);
      const { deps } = await copy.clone();
      probe.forced = false;
      expect(agePostQuantumAvailable()).toBe(false);
      const result = await restoreRecoveryCopy(deps, {
        identity: keyFileText([legacy, hybrid]),
      });
      expect(result.restored).toEqual([...PATHS].sort());
      const decrypt = copy.sops.calls.find((call) => call.args[0] === "decrypt");
      expect(decrypt?.env?.SOPS_AGE_KEY?.split("\n")).toEqual([legacy.identity, hybrid.identity]);
    },
  );

  it.skipIf(NO_PQ)(
    "stops a file of two other keys with SECRETS_KEY_REJECTED and writes nothing (needs Node.js 24.15 or later)",
    async () => {
      const hybrid = generateAgeIdentity(undefined, { postQuantum: true });
      const others = [
        generateAgeIdentity(undefined, { postQuantum: false }),
        generateAgeIdentity(undefined, { postQuantum: true }),
      ];
      const { deps } = await (await sealedCopy(hybrid.recipient)).clone();
      const error = await failure(restoreRecoveryCopy(deps, { identity: keyFileText(others) }));
      expect(error.code).toBe("SECRETS_KEY_REJECTED");
      for (const { identity } of others) expect(error.message).not.toContain(identity);
      expect(await readLocal(deps, PATHS)).toEqual(
        Object.fromEntries(PATHS.map((p) => [p, undefined])),
      );
    },
  );

  it("refuses a key file with a line that is no age identity before sops runs, without repeating it", async () => {
    const legacy = generateAgeIdentity(undefined, { postQuantum: false });
    const copy = await sealedCopy(legacy.recipient);
    const { deps } = await copy.clone();
    const broken = `${legacy.identity.slice(0, -1)}${legacy.identity.endsWith("Q") ? "P" : "Q"}`;
    const error = await failure(
      restoreRecoveryCopy(deps, { identity: `${legacy.identity}\n${broken}\n` }),
    );
    expect(error.code).toBe("INVALID_INPUT");
    expect(`${error.message} ${error.hint}`).not.toContain(broken.slice(16));
    expect(copy.sops.calls.filter((call) => call.args[0] === "decrypt")).toEqual([]);
  });
});

const SOPS = process.env.OPSCREW_SOPS_BIN;
if (!SOPS)
  console.warn("OPSCREW_SOPS_BIN is not set: skipping the recovery copy through real sops.");

describe.skipIf(!SOPS)("the recovery copy through real sops", () => {
  it("makes the copy, restores it on another computer with the key, and refuses another key", async () => {
    const env = { ...process.env, OPSCREW_SOPS_BIN: SOPS };
    const runner = new NodeCommandRunner();
    const { deps, keyText, root } = await newComputer({ runner, env });
    const copy = await readFile(join(root, "opscrew/secrets.sops.json"), "utf8");
    for (const secret of Object.values(VALUES)) expect(copy).not.toContain(secret);
    const parsed = JSON.parse(copy) as { files: Record<string, string>; sops: { version: string } };
    expect(Object.keys(parsed.files).sort()).toEqual([...PATHS].sort());
    expect(parsed.sops.version).toBe(LOCAL_TOOLS.sops.version);

    const wrong = await failure(
      restoreRecoveryCopy(deps, { identity: generateAgeIdentity().identity }),
    );
    expect(wrong.code).toBe("SECRETS_KEY_REJECTED");
    expect(await readLocal(deps, PATHS)).toEqual(
      Object.fromEntries(PATHS.map((p) => [p, undefined])),
    );

    const result = await restoreRecoveryCopy(deps, { identity: keyText });
    expect(result.restored).toEqual([...PATHS].sort());
    expect(await readLocal(deps, PATHS)).toEqual(provisionedFiles());
    const record = JSON.parse(await readFile(join(deps.paths.stateDir, "recovery.json"), "utf8"));
    expect(record.copySha256).toBe(sha256Hex(copy));
    expect(await refreshRecoveryCopy(deps, PLAN)).toEqual({ changed: false });

    // A changed file is encrypted again to .sops.yaml's recipient, with no key, and opens with it.
    await writeLocal(deps, { "state/server.json": '{"ipv4":"203.0.113.11"}\n' });
    const next = await refreshRecoveryCopy(deps, PLAN);
    if (!next.changed) throw new Error(`no copy: ${next.warning}`);
    await writeRepositoryFiles(root, next.repositoryFiles);
    await rm(localPath(deps.paths, "state/server.json"));
    const again = await restoreRecoveryCopy(deps, { identity: keyText });
    expect(again.restored).toEqual(["state/server.json"]);
  }, 120_000);
});
