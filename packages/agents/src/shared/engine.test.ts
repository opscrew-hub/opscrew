import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { IacEngine, IacEngineName, IacRunOptions, ResourceAction } from "@opscrew/contracts";
import { tfstateFile } from "@opscrew/core";
import { fakeSecret, fakeToken } from "@opscrew/core/testing";
import { selectEngine, tofuEncryptionEnv } from "@opscrew/iac-engine";
import type { CloudProvider } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import { describe, expect, it, vi } from "vitest";
import { createdPlan } from "../design/created";
import {
  createTestPhaseDeps,
  DATA_ZONE,
  encryptedState,
  FakeEngine,
  MANAGED_TUNNEL,
  ownPlan,
  plainState,
  testPlan,
  withStateList,
} from "../testing";
import { generatedValuesFile } from "./app-secrets";
import {
  chooseEngine,
  describeChanges,
  existingStateEngine,
  hasState,
  hasStateFile,
  projectEngine,
  stateContents,
} from "./engine";
import { pollUntil } from "./wait";

vi.mock("@opscrew/iac-engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@opscrew/iac-engine")>()),
  selectEngine: vi.fn(async () => new FakeEngine()),
}));

/** The registry with Hetzner given one root variable, fed from `FAKE_PROJECT_ID`. */
vi.mock("@opscrew/providers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@opscrew/providers")>();
  return {
    ...actual,
    CLOUD_PROVIDERS: actual.CLOUD_PROVIDERS.map((provider) =>
      provider.id === "hetzner"
        ? {
            ...provider,
            terraform: {
              ...provider.terraform,
              rootVariables: [
                {
                  name: "fake_project_id",
                  description: "The project.",
                  fromEnv: "FAKE_PROJECT_ID",
                },
              ],
            },
          }
        : provider,
    ),
  };
});

describe("chooseEngine", () => {
  it("has the engine remove every registered provider's login cache", async () => {
    const deps = await createTestPhaseDeps();
    await chooseEngine(deps, "auto");
    const files = CLOUD_PROVIDERS.flatMap((provider) => provider.terraform.homeCacheFiles);
    expect(files).toContain(".cache/contabo/terraform/token");
    expect(vi.mocked(selectEngine)).toHaveBeenCalledWith(
      "auto",
      expect.objectContaining({ homeCacheFiles: files }),
    );
  });

  it("starts every command of the engine without the address updater's tokens", async () => {
    const deps = await createTestPhaseDeps();
    deps.env.OPSCREW_DNS_UPDATER_TOKEN = fakeSecret("cloudflare-token", "updater");
    deps.env.OPSCREW_NEW_DNS_UPDATER_TOKEN = fakeSecret("cloudflare-token", "new-updater");
    deps.env.CLOUDFLARE_API_TOKEN = fakeSecret("cloudflare-token", "own");
    vi.mocked(selectEngine).mockClear();
    await chooseEngine(deps, "auto");
    const { env } = vi.mocked(selectEngine).mock.calls[0]?.[1] ?? {};
    expect(env).not.toHaveProperty("OPSCREW_DNS_UPDATER_TOKEN");
    expect(env).not.toHaveProperty("OPSCREW_NEW_DNS_UPDATER_TOKEN");
    expect(env?.CLOUDFLARE_API_TOKEN).toBe(deps.env.CLOUDFLARE_API_TOKEN);
    // This computer's own variables stay as they are.
    expect(deps.env.OPSCREW_DNS_UPDATER_TOKEN).toBeDefined();
  });
});

const tofu = async (): Promise<IacEngine> => new FakeEngine();
const terraform = async (): Promise<IacEngine> =>
  Object.assign(new FakeEngine(), {
    info: { name: "terraform" as const, version: "1.9.0", binary: "/fake/terraform" },
  });

describe("projectEngine", () => {
  it("never hands the engine the address updater's tokens, with or without encryption", async () => {
    const deps = await createTestPhaseDeps();
    deps.env.OPSCREW_DNS_UPDATER_TOKEN = fakeSecret("cloudflare-token", "updater");
    deps.env.OPSCREW_NEW_DNS_UPDATER_TOKEN = fakeSecret("cloudflare-token", "new-updater");
    deps.env.CLOUDFLARE_API_TOKEN = fakeSecret("cloudflare-token", "own");
    for (const plan of [testPlan(), { infra: { ...testPlan().infra, stateEncryption: false } }]) {
      const { env } = await projectEngine(deps, plan, { services: { engine: tofu } });
      expect(env).not.toHaveProperty("OPSCREW_DNS_UPDATER_TOKEN");
      expect(env).not.toHaveProperty("OPSCREW_NEW_DNS_UPDATER_TOKEN");
      // The engine's provider still gets OpsCrew's own token; this computer's variables stay.
      expect(env.CLOUDFLARE_API_TOKEN).toBe(deps.env.CLOUDFLARE_API_TOKEN);
    }
    expect(deps.env.OPSCREW_DNS_UPDATER_TOKEN).toBeDefined();
  });

  it("gives OpenTofu the load balancer's certificate only where the state keeps it, encrypted", async () => {
    const deps = await createTestPhaseDeps();
    const key = fakeToken("{{hex:64}}", "origin-key");
    const values = { originTls: { ORIGIN_TLS_CERT: "certificate", ORIGIN_TLS_KEY: key } };
    await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
    await writeFile(generatedValuesFile(deps), JSON.stringify(values));
    const { infra } = testPlan();
    const on = (provider: string, edit: Partial<typeof infra> = {}) =>
      ({
        infra: { ...infra, ...edit },
        target: { ...testPlan().target, provider },
        scaling: { loadBalancer: { kind: "provider", policy: "round_robin" } },
      }) as Parameters<typeof projectEngine>[1];
    const read = async (plan: Parameters<typeof projectEngine>[1]) =>
      (await projectEngine(deps, plan, { services: { engine: tofu } })).env
        .TF_VAR_lb_certificate_key;
    expect(await read(on("linode"))).toBe(key);
    expect(deps.redactor.redact(key)).not.toContain(key);
    expect(await read(on("linode", { stateEncryption: false }))).toBeUndefined();
    expect(await read(on("hetzner"))).toBeUndefined();
    expect(await read({ ...on("linode"), scaling: undefined })).toBeUndefined();
  });

  it("makes the state passphrase once for OpenTofu and sets TF_ENCRYPTION", async () => {
    const deps = await createTestPhaseDeps();
    const plan = testPlan();
    expect(plan.infra.stateEncryption).toBe(true);
    const { engine, env } = await projectEngine(deps, plan, { services: { engine: tofu } });
    expect(engine.info.name).toBe("tofu");
    const passphrase = (await readFile(deps.paths.files.statePassphrase, "utf8")).trim();
    expect(env.TF_ENCRYPTION).toContain(passphrase);
    expect(deps.redactor.redact(passphrase)).not.toContain(passphrase);
  });

  it("only reads the passphrase on request: stops without one, or goes on without it", async () => {
    const deps = await createTestPhaseDeps();
    const plan = testPlan();
    await expect(
      projectEngine(deps, plan, {
        services: { engine: tofu },
        passphrase: { requiredBy: "opscrew retarget --to digitalocean" },
      }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "The OpenTofu state is encrypted, but this computer does not have its passphrase. Nothing was changed.",
      hint: `Copy the state passphrase file from the computer that ran \`opscrew provision\` to ${deps.paths.files.statePassphrase}, then run \`opscrew retarget --to digitalocean\` again.`,
    });
    expect(existsSync(deps.paths.files.statePassphrase)).toBe(false);
    const quiet = await projectEngine(deps, plan, {
      services: { engine: tofu },
      passphrase: "if-present",
    });
    expect(quiet.env.TF_ENCRYPTION).toBeUndefined();
    await mkdir(dirname(deps.paths.files.statePassphrase), { recursive: true });
    await writeFile(deps.paths.files.statePassphrase, "short\n");
    await expect(
      projectEngine(deps, plan, { services: { engine: tofu }, passphrase: "if-present" }),
    ).rejects.toMatchObject({ code: "ARTIFACT_INVALID" });
  });

  it("encrypts under the key name the environment's state has, which each rotation alternates (025)", async () => {
    const deps = await createTestPhaseDeps();
    const plan = testPlan();
    const passphrase = await writePassphrase(deps);
    const engine = { services: { engine: tofu } };
    // No state yet, or a blank one: OpsCrew's first name.
    expect((await projectEngine(deps, plan, engine)).env.TF_ENCRYPTION).toBe(
      tofuEncryptionEnv(passphrase),
    );
    await mkdir(dirname(tfstateFile(deps.paths)), { recursive: true });
    await writeFile(tfstateFile(deps.paths), "\n");
    expect((await projectEngine(deps, plan, engine)).env.TF_ENCRYPTION).toBe(
      tofuEncryptionEnv(passphrase),
    );
    // A state a rotation rewrote names the other key in its plaintext meta.
    await writeFile(tfstateFile(deps.paths), encryptedUnder("opscrew_next"));
    const { env } = await projectEngine(deps, plan, { ...engine, passphrase: "if-present" });
    expect(env.TF_ENCRYPTION).toBe(tofuEncryptionEnv(passphrase, { name: "opscrew_next" }));
  });

  it("reads the key name from the first state that is there: a bucket's, without the environment's own", async () => {
    const deps = await createTestPhaseDeps();
    const passphrase = await writePassphrase(deps);
    await mkdir(deps.paths.files.tfstateDir, { recursive: true });
    await writeFile(tfstateFile(deps.paths), "");
    await writeFile(
      join(deps.paths.files.tfstateDir, "storage.tfstate"),
      encryptedUnder("opscrew_next"),
    );
    const { env } = await projectEngine(deps, testPlan(), { services: { engine: tofu } });
    expect(env.TF_ENCRYPTION).toBe(tofuEncryptionEnv(passphrase, { name: "opscrew_next" }));
  });

  it("stops while a rotation of the state passphrase is unfinished, naming the command that ends it", async () => {
    const deps = await createTestPhaseDeps();
    await writePassphrase(deps);
    await writeFile(
      `${deps.paths.files.statePassphrase}.next`,
      `${randomBytes(24).toString("base64url")}\n`,
    );
    for (const passphrase of ["create", "if-present", { requiredBy: "opscrew drift" }] as const) {
      await expect(
        projectEngine(deps, testPlan(), { services: { engine: tofu }, passphrase }),
      ).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("A rotation of the state passphrase is unfinished"),
        hint: "Run `opscrew rotate state-passphrase` to finish it, then run the command again.",
      });
    }
    // Terraform never reads the passphrase.
    await expect(
      projectEngine(deps, testPlan(), { services: { engine: terraform } }),
    ).resolves.toBeDefined();
  });

  it("passes each provider's root variable as TF_VAR_ from its credential, masked", async () => {
    const project = "fake-project-0001";
    for (const plan of [testPlan(), { infra: { ...testPlan().infra, stateEncryption: false } }]) {
      const deps = await createTestPhaseDeps();
      deps.env.FAKE_PROJECT_ID = project;
      const { env } = await projectEngine(deps, plan, { services: { engine: tofu } });
      expect(env.TF_VAR_fake_project_id).toBe(project);
      expect(deps.redactor.redact(`id ${project}`)).not.toContain(project);
      // This computer's own environment is left as it was.
      expect(deps.env).not.toHaveProperty("TF_VAR_fake_project_id");
    }
  });

  it("changes nothing for a root variable whose credential is not set", async () => {
    const deps = await createTestPhaseDeps();
    const { env } = await projectEngine(deps, testPlan(), { services: { engine: terraform } });
    expect(env).toEqual(deps.env);
    expect(env).not.toHaveProperty("TF_VAR_fake_project_id");
    // A blank credential counts as not set.
    deps.env.FAKE_PROJECT_ID = "   ";
    const blank = await projectEngine(deps, testPlan(), { services: { engine: terraform } });
    expect(blank.env).not.toHaveProperty("TF_VAR_fake_project_id");
  });

  it("gives Terraform no encryption", async () => {
    const deps = await createTestPhaseDeps();
    const { env } = await projectEngine(deps, testPlan(), { services: { engine: terraform } });
    expect(env.TF_ENCRYPTION).toBeUndefined();
  });

  it("existingStateEngine never makes a passphrase, says which engine it uses and warns Terraform", async () => {
    const deps = await createTestPhaseDeps();
    const plan = testPlan();
    await expect(
      existingStateEngine(deps, plan, { services: { engine: tofu }, command: "opscrew destroy" }),
    ).rejects.toMatchObject({ hint: expect.stringContaining("then run `opscrew destroy` again.") });
    expect(existsSync(deps.paths.files.statePassphrase)).toBe(false);

    const { engine } = await existingStateEngine(deps, plan, {
      services: { engine: terraform },
      command: "opscrew destroy",
    });
    expect(engine.info.name).toBe("terraform");
    expect(deps.reporter.text()).toContain("Using Terraform 1.9.0.");
    expect(deps.reporter.text()).toContain(
      "If OpenTofu provisioned this deployment, run `opscrew destroy --engine tofu` instead.",
    );
    expect(existsSync(deps.paths.files.plansDir)).toBe(true);
  });

  describe("with target.created", () => {
    const creator = CLOUD_PROVIDERS.find(
      ({ id, terraform }) => setsUpByHostPlan(id) && !terraform.connectorServerAdoption,
    );
    if (creator === undefined) throw new Error("no provider sets its servers up by host plans");
    const plan = createdPlan(ownPlan(), {
      provider: creator.id as CloudProvider,
      serverType: creator.samples.serverType,
    });
    /** The creator's settings, with its token from the declaration's sample. */
    const settings = () => {
      const [endpoint = "", token = ""] = creator.credentials.envVars;
      const sample = creator.credentials.tokenRules[0]?.sample ?? "";
      return { [endpoint]: "https://hypervisor.example.test:8006", [token]: fakeToken(sample) };
    };
    /** The creator's flag that turns its certificate checks off (beside its endpoint's name). */
    const insecureFlag = (creator.credentials.envVars[0] ?? "").replace(/[^_]+$/, "INSECURE");
    const checked = (result: { ok: boolean; message: string }) => {
      const verify = vi.fn(async () => result);
      return { verify, provider: { configured: true, verify } };
    };

    it("runs the creator connector's credential check before the engine, and says it", async () => {
      const deps = await createTestPhaseDeps();
      const order: string[] = [];
      const { verify, provider } = checked({ ok: true, message: "Ready (TLS via public roots)." });
      verify.mockImplementation(async () => {
        order.push("check");
        return { ok: true, message: "Ready (TLS via public roots)." };
      });
      const setup = await projectEngine(deps, plan, {
        services: {
          engine: async () => {
            order.push("engine");
            return new FakeEngine();
          },
          provider,
        },
      });
      expect(order).toEqual(["check", "engine"]);
      expect(setup.creator).toBe("Ready (TLS via public roots).");
      expect(deps.reporter.text()).toContain("Ready (TLS via public roots).");
    });

    it("stops before the engine when the check fails, saying what to fix", async () => {
      const deps = await createTestPhaseDeps();
      const engine = vi.fn(tofu);
      const { provider } = checked({ ok: false, message: "The template is missing." });
      for (const run of [
        () => projectEngine(deps, plan, { services: { engine, provider } }),
        () => existingStateEngine(deps, plan, { services: { engine, provider }, command: "x" }),
      ]) {
        await expect(run()).rejects.toMatchObject({
          code: "CREDENTIALS_INVALID",
          message: expect.stringMatching(
            new RegExp(
              `^OpsCrew checks ${creator.displayName} .*The template is missing\\. Nothing was changed\\.$`,
            ),
          ),
          hint: expect.stringContaining("then run the command again"),
        });
      }
      expect(engine).not.toHaveBeenCalled();
    });

    it("refuses the creator's insecure flag through its own connector, before any request", async () => {
      const deps = await createTestPhaseDeps({ env: { ...settings(), [insecureFlag]: "1" } });
      const engine = vi.fn(tofu);
      const error = await projectEngine(deps, plan, { services: { engine } }).catch((e) => e);
      expect(error).toMatchObject({
        code: "CREDENTIALS_INVALID",
        message: expect.stringContaining(insecureFlag),
      });
      expect(engine).not.toHaveBeenCalled();
      const token = settings()[creator.credentials.envVars[1] ?? ""] ?? "";
      expect(`${error.message} ${error.hint}`).not.toContain(token);
    });

    it("checks nothing for an own server OpsCrew doesn't create", async () => {
      const deps = await createTestPhaseDeps({ env: { [insecureFlag]: "1" } });
      const { provider, verify } = checked({ ok: false, message: "never asked" });
      const setup = await projectEngine(deps, ownPlan(), { services: { engine: tofu, provider } });
      expect(verify).not.toHaveBeenCalled();
      expect(setup.creator).toBeUndefined();
    });
  });

  it("tells whether the state file has content", async () => {
    const deps = await createTestPhaseDeps();
    expect(await hasState(deps.paths)).toBe(false);
    await mkdir(dirname(tfstateFile(deps.paths)), { recursive: true });
    await writeFile(tfstateFile(deps.paths), "");
    expect(await hasState(deps.paths)).toBe(false);
    await writeFile(tfstateFile(deps.paths), "{}");
    expect(await hasState(deps.paths)).toBe(true);
  });

  it("tells whether any state file has content", async () => {
    const deps = await createTestPhaseDeps();
    const file = join(deps.paths.stateDir, "elsewhere", "storage.tfstate");
    expect(await hasStateFile(file)).toBe(false);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "");
    expect(await hasStateFile(file)).toBe(false);
    await writeFile(file, "{}");
    expect(await hasStateFile(file)).toBe(true);
  });
});

describe("describeChanges", () => {
  it("shows each change with its action's sign, one per line", () => {
    const change = (action: ResourceAction, address: string) => ({
      address,
      type: "t",
      name: "n",
      provider: "p",
      action,
    });
    expect(
      describeChanges([
        change("create", "module.dns.a"),
        change("update", "module.dns.b"),
        change("delete", "module.server.c"),
        change("replace", "module.server.d"),
      ]),
    ).toEqual([
      "  + create  module.dns.a",
      "  ~ update  module.dns.b",
      "  - delete  module.server.c",
      "  ± replace module.server.d",
    ]);
  });
});

describe("pollUntil", () => {
  it("returns the first answer, or undefined at the deadline without sleeping past it", async () => {
    let now = 0;
    const waits: number[] = [];
    const sleep = async (ms: number) => {
      waits.push(ms);
      now += ms;
    };
    let calls = 0;
    const found = await pollUntil(async () => (++calls === 3 ? "done" : undefined), {
      timeoutMs: 60_000,
      intervalMs: 5_000,
      sleep,
      now: () => now,
    });
    expect(found).toBe("done");
    expect(waits).toEqual([5_000, 5_000]);

    waits.length = 0;
    now = 0;
    const never = await pollUntil(async () => undefined, {
      timeoutMs: 12_000,
      intervalMs: 5_000,
      sleep,
      now: () => now,
    });
    expect(never).toBeUndefined();
    expect(waits).toEqual([5_000, 5_000, 2_000]);
  });
});

async function setup(content: string | undefined) {
  const deps = await createTestPhaseDeps();
  const file = join(await mkdtemp(join(deps.paths.root, "state-")), "prod.tfstate");
  if (content !== undefined) await writeFile(file, content);
  return { deps, file };
}

/** A test engine named `name` with a scripted `state list` for encrypted state. */
function listing(inside: string[] | undefined, name: IacEngineName = "tofu") {
  const engine = new FakeEngine();
  Object.defineProperty(engine, "info", { value: { ...engine.info, name } });
  return withStateList(engine, () => inside);
}

async function writePassphrase(deps: Awaited<ReturnType<typeof createTestPhaseDeps>>) {
  const passphrase = randomBytes(24).toString("base64url");
  await mkdir(dirname(deps.paths.files.statePassphrase), { recursive: true });
  await writeFile(deps.paths.files.statePassphrase, `${passphrase}\n`);
  return passphrase;
}

/** The outside of an encrypted state whose plaintext meta names OpsCrew's key `name`. */
function encryptedUnder(name: string): string {
  const state = JSON.parse(encryptedState()) as Record<string, unknown>;
  return JSON.stringify({
    ...state,
    meta: { [`key_provider.pbkdf2.${name}`]: randomBytes(16).toString("base64") },
  });
}

describe("stateContents", () => {
  it("asks the engine for managed resources: none in an emptied state, outputs and data sources do not count", async () => {
    for (const [content, expected] of [
      [plainState([MANAGED_TUNNEL]), "resources"],
      [plainState([]), "nothing"],
      [plainState([DATA_ZONE]), "nothing"],
    ] as const) {
      const { deps, file } = await setup(content);
      const engine = listing(undefined);
      expect(await stateContents(deps, file, async () => engine)).toBe(expected);
      expect(engine.stateCalls).toEqual([{ file, encryption: undefined }]);
    }
  });

  it("gives its state list none of the address updater's tokens", async () => {
    const { deps, file } = await setup(plainState([]));
    deps.env.OPSCREW_DNS_UPDATER_TOKEN = fakeSecret("cloudflare-token", "updater");
    deps.env.OPSCREW_NEW_DNS_UPDATER_TOKEN = fakeSecret("cloudflare-token", "new-updater");
    const engine = listing(undefined);
    const list = vi.spyOn(engine, "stateResources");
    await stateContents(deps, file, async () => engine);
    const [, options] = list.mock.calls[0] as unknown as [string, IacRunOptions?];
    const env = options?.env;
    expect(env).toBeDefined();
    expect(env).not.toHaveProperty("OPSCREW_DNS_UPDATER_TOKEN");
    expect(env).not.toHaveProperty("OPSCREW_NEW_DNS_UPDATER_TOKEN");
  });

  it("gives the engine each provider's root variable as TF_VAR_, masked", async () => {
    const { deps, file } = await setup(plainState([MANAGED_TUNNEL]));
    deps.env.FAKE_PROJECT_ID = "fake-project-0001";
    const engine = listing(undefined);
    const spy = vi.spyOn(engine as IacEngine, "stateResources");
    await stateContents(deps, file, async () => engine);
    expect(spy.mock.calls[0]?.[1]?.env?.TF_VAR_fake_project_id).toBe("fake-project-0001");
    expect(deps.redactor.redact("fake-project-0001")).not.toContain("fake-project-0001");
  });

  it("holds nothing without a state file or with a blank one, without asking for an engine", async () => {
    for (const content of [undefined, "  \n"]) {
      const { deps, file } = await setup(content);
      let asked = false;
      const engine = async () => {
        asked = true;
        return listing(undefined);
      };
      expect(await stateContents(deps, file, engine)).toBe("nothing");
      expect(asked).toBe(false);
    }
  });

  it("opens an encrypted state with TF_ENCRYPTION from the existing passphrase (OpenTofu only)", async () => {
    const { deps, file } = await setup(encryptedState());
    const passphrase = await writePassphrase(deps);
    const removed = listing([]);
    expect(await stateContents(deps, file, async () => removed)).toBe("nothing");
    expect(removed.stateCalls).toEqual([{ file, encryption: tofuEncryptionEnv(passphrase) }]);
    expect(deps.redactor.redact(`x ${passphrase} y`)).toBe("x [REDACTED:state-passphrase] y");
    const held = listing(["module.tunnel.cloudflare_zero_trust_tunnel_cloudflared.this"]);
    expect(await stateContents(deps, file, async () => held)).toBe("resources");

    // Terraform cannot read OpenTofu-encrypted state.
    const terraform = listing([], "terraform");
    expect(await stateContents(deps, file, async () => terraform)).toBe("unknown");
    expect(terraform.stateCalls).toEqual([]);
  });

  it("opens a state a rotation rewrote under the key name its meta has (025)", async () => {
    const { deps, file } = await setup(encryptedUnder("opscrew_next"));
    const passphrase = await writePassphrase(deps);
    const engine = listing([]);
    expect(await stateContents(deps, file, async () => engine)).toBe("nothing");
    expect(engine.stateCalls).toEqual([
      { file, encryption: tofuEncryptionEnv(passphrase, { name: "opscrew_next" }) },
    ]);
  });

  it("is unknown when the engine cannot read the state, or there is no passphrase or engine", async () => {
    const { deps, file } = await setup(encryptedState());
    // No passphrase on this computer: never created, never asked of the engine.
    const engine = listing([]);
    expect(await stateContents(deps, file, async () => engine)).toBe("unknown");
    expect(engine.stateCalls).toEqual([]);
    await expect(readFile(deps.paths.files.statePassphrase, "utf8")).rejects.toThrow();

    await writePassphrase(deps);
    expect(await stateContents(deps, file, async () => listing(undefined))).toBe("unknown");
    const missing = async (): Promise<IacEngine> => {
      throw new Error("no engine");
    };
    expect(await stateContents(deps, file, missing)).toBe("unknown");
    const damaged = await setup("{ not json");
    expect(await stateContents(damaged.deps, damaged.file, async () => engine)).toBe("unknown");
  });

  it("counts a plain state through the engine's `state list`: no instance is nothing, a non-state is unknown", async () => {
    const fake = async () => new FakeEngine();
    for (const [content, expected] of [
      [plainState([MANAGED_TUNNEL]), "resources"],
      [plainState([]), "nothing"],
      [plainState([DATA_ZONE]), "nothing"],
      [plainState([{ ...MANAGED_TUNNEL, instances: [] }]), "nothing"],
      [JSON.stringify({ fake: true }), "unknown"],
      [encryptedState(), "unknown"],
    ] as const) {
      const { deps, file } = await setup(content);
      expect(await stateContents(deps, file, fake)).toBe(expected);
    }
  });
});
