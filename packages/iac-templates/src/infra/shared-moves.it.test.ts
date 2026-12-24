/**
 * Every root that ends a move with a shared deploy key (or tag) changing place, planned by the real
 * engines (finding 23 of feature 105): `validate` accepts `moved` blocks that `plan` refuses.
 *
 * Downloads every provider with shared resources, so only with OPSCREW_IT=1; full-check.yml runs
 * it. Nothing real is reached: the credentials are placeholders, the state is made from what the
 * engine itself plans for each resource, `-refresh=false` asks no provider about it, and the
 * providers that log in or look something up while they plan (Contabo, OVHcloud) are sent to a
 * local stand-in.
 */
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NodeCommandRunner } from "@opscrew/core";
import { type DetectedEngine, detectEngines } from "@opscrew/iac-engine";
import type { CloudProvider } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testTarget } from "../__fixtures__/layouts";
import {
  otherSide,
  SHARING,
  type SharedMoveRoot,
  sharedMoveRoots,
} from "./__fixtures__/shared-moves";
import { sharedResources } from "./index";

const runIt = process.env.OPSCREW_IT === "1";
const detected = runIt ? await detectEngines() : [];
const NAMES = ["tofu", "terraform"] as const;
const usable = (name: (typeof NAMES)[number]): DetectedEngine | undefined =>
  detected.find((engine) => engine.name === name && engine.supported);
const TIMEOUT = 300_000;

/** A resource as `show -json` gives it. */
interface PlannedResource {
  address: string;
  type: string;
  name: string;
  provider_name: string;
  schema_version: number;
  values: Record<string, unknown>;
}

interface PlannedModule {
  resources?: PlannedResource[];
  child_modules?: PlannedModule[];
}

interface PlanJson {
  planned_values: { root_module: PlannedModule };
  resource_changes?: {
    address: string;
    previous_address?: string;
    change: { actions: string[] };
  }[];
}

/** A login token's shape (Contabo's provider reads its expiry), made up. */
function placeholderToken(): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    part({ alg: "HS256", typ: "JWT" }),
    part({ sub: "1", iat: 1, exp: 4_102_444_800 }),
    Buffer.from("sig").toString("base64url"),
  ].join(".");
}

/** Answers what the providers ask while they plan, whatever the credentials. */
function standIn(): Server {
  const targets = SHARING.map(testTarget);
  const answer = (path: string): unknown => {
    if (path.includes("token")) {
      return { access_token: placeholderToken(), token_type: "bearer", expires_in: 3600 };
    }
    if (path.endsWith("/auth/time")) return Math.floor(Date.now() / 1000);
    if (path.endsWith("/auth/details")) {
      return {
        account: "x",
        allowedRoutes: [],
        identities: [],
        method: "consumer_key",
        roles: [],
        user: "",
      };
    }
    if (path.includes("instance/flavor")) {
      return targets.map(({ serverType: name, location: region }) => ({ id: name, name, region }));
    }
    if (path.includes("instance/image")) {
      const region = new URL(path, "http://127.0.0.1").searchParams.get("region");
      return [{ id: "i1", name: "Ubuntu 24.04", region }];
    }
    return [];
  };
  return createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(answer(request.url ?? "")));
    });
  });
}

it.runIf(runIt && process.env.CI !== undefined)("CI has both engines", () => {
  expect(NAMES.map((name) => usable(name)?.name)).toEqual([...NAMES]);
});

for (const name of NAMES) {
  const engine = usable(name);
  if (runIt && engine === undefined) {
    console.warn(
      `[iac-templates] skipping the ${name} plans of the moves' roots: no usable ${name} binary (set OPSCREW_${name.toUpperCase()}_BIN or add it to PATH).`,
    );
  }

  describe.skipIf(engine === undefined)(
    `${name} plans the shared keys' moves (integration)`,
    () => {
      const runner = new NodeCommandRunner();
      /** What the engine plans for each shared resource, by its address in the root. */
      const planned = new Map<string, PlannedResource>();
      let base: string;
      let server: Server;
      let env: Record<string, string | undefined>;

      beforeAll(async () => {
        base = await mkdtemp(join(tmpdir(), `opscrew-shared-moves-${name}-`));
        await mkdir(join(base, "cache"));
        server = standIn();
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        env = {
          ...process.env,
          ...Object.fromEntries(
            CLOUD_PROVIDERS.flatMap(({ credentials }) => credentials.envVars).map((variable) => [
              variable,
              "x".repeat(64),
            ]),
          ),
          CLOUDFLARE_API_TOKEN: "0".repeat(40),
          // OVHcloud's provider takes one way to log in, and refuses two.
          OVH_CLIENT_ID: undefined,
          OVH_CLIENT_SECRET: undefined,
          OVH_ENDPOINT: `${at}/v1`,
          TF_VAR_ovhcloud_project_id: "0".repeat(32),
          CNTB_API: at,
          CNTB_OAUTH2_TOKEN_URL: `${at}/token`,
          // Contabo's provider keeps its token under the home folder.
          HOME: join(base, "home"),
          USERPROFILE: join(base, "home"),
          TF_PLUGIN_CACHE_DIR: join(base, "cache"),
          // Each root is initialised once: without this its missing lock file leaves the cache unused.
          TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE: "1",
          CHECKPOINT_DISABLE: "1",
        };
      });
      afterAll(async () => {
        server?.close();
        if (base) await rm(base, { recursive: true, force: true });
      });

      async function run(cwd: string, args: string[]): Promise<string> {
        await rm(join(base, "home"), { recursive: true, force: true });
        await mkdir(join(base, "home"));
        const result = await runner.run(engine?.binary ?? name, args, { cwd, env });
        expect(result.exitCode, `${name} ${args[0]}: ${result.stderr}`).toBe(0);
        return result.stdout;
      }

      /** Plans `root` over a state of `resources`. */
      async function planOf(root: SharedMoveRoot, resources: readonly object[]): Promise<PlanJson> {
        const folder = await mkdtemp(join(base, "root-"));
        for (const file of root.files) {
          await mkdir(dirname(join(folder, file.path)), { recursive: true });
          await writeFile(join(folder, file.path), file.content);
        }
        const state = join(folder, "infra.tfstate");
        if (resources.length > 0) {
          await writeFile(
            state,
            JSON.stringify({
              version: 4,
              terraform_version: engine?.version,
              serial: 1,
              lineage: randomUUID(),
              outputs: {},
              resources,
            }),
          );
        }
        const cwd = join(folder, "opscrew/infra/prod");
        await run(cwd, ["init", "-input=false", "-no-color", `-backend-config=path=${state}`]);
        await run(cwd, [
          "plan",
          "-refresh=false",
          "-input=false",
          "-lock=false",
          "-no-color",
          "-out=x.plan",
        ]);
        const plan = JSON.parse(
          await run(cwd, ["show", "-json", "-no-color", "x.plan"]),
        ) as PlanJson;
        await rm(folder, { recursive: true, force: true });
        return plan;
      }

      /** What the engine plans for `provider`'s shared resources, from a root that holds them. */
      async function learn(provider: CloudProvider): Promise<void> {
        const wanted = sharedResources(provider);
        if (wanted.every((address) => planned.has(address))) return;
        const root = sharedMoveRoots(provider, otherSide(provider)).find(({ keys }) =>
          keys.every((key) => key.provider === provider && key.to("x") === "x"),
        );
        const { planned_values: values } = await planOf(root as SharedMoveRoot, []);
        for (const resource of values.root_module.resources ?? []) {
          if (wanted.includes(resource.address)) planned.set(resource.address, resource);
        }
        expect(wanted.filter((address) => !planned.has(address))).toEqual([]);
      }

      /** `address` in a state, at the place `at` it has there. */
      function inState(address: string, at: string): object {
        const resource = planned.get(address) as PlannedResource;
        const module = at.endsWith("[0]") ? at.slice(0, -`.${address}[0]`.length) : undefined;
        return {
          ...(module === undefined ? {} : { module }),
          mode: "managed",
          type: resource.type,
          name: resource.name,
          provider: `provider["${resource.provider_name}"]`,
          instances: [
            {
              ...(module === undefined ? {} : { index_key: 0 }),
              schema_version: resource.schema_version,
              attributes: { ...resource.values, id: "1" },
              sensitive_attributes: [],
            },
          ],
        };
      }

      it.each(
        SHARING.flatMap((id) =>
          sharedMoveRoots(id, otherSide(id)).map((root) => [id, root.label, root] as const),
        ),
      )(
        "%s: %s",
        async (_id, _label, root) => {
          for (const { provider } of root.keys) await learn(provider);
          const all = root.keys.flatMap((key) =>
            sharedResources(key.provider).map((address) => ({
              address,
              from: key.from(address),
              to: key.to(address),
            })),
          );
          const plan = await planOf(
            root,
            all.map(({ address, from }) => inState(address, from)),
          );
          // The key itself stays as it is at the provider: only its address in the state changes.
          const changes = (plan.resource_changes ?? []).filter(({ address, previous_address }) =>
            all.some((each) =>
              [each.from, each.to].some((a) => a === address || a === previous_address),
            ),
          );
          expect(
            changes.map(({ address, previous_address: from = address, change }) => ({
              from,
              to: address,
              actions: change.actions,
            })),
          ).toEqual(
            expect.arrayContaining(all.map(({ from, to }) => ({ from, to, actions: ["no-op"] }))),
          );
          expect(changes).toHaveLength(all.length);
        },
        TIMEOUT,
      );
    },
  );
}
