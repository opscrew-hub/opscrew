/**
 * A storage server's replacement keeps its volume (FR-7609, SC-7605). For every provider whose
 * declaration has a volume (ADR 0029, D16), the root of a storage server there (`storagePlan`, no
 * records) is planned offline from the state a create left: no refresh, placeholder tokens, and the
 * storage server replaced (`-replace`, as a server type the provider can't resize in place does).
 * The plan replaces the server and neither deletes nor replaces the volume: the resource its
 * module's `volume_id` output names, in every `module "volume_*"`. Only the attachment may move,
 * which a provider that attaches on the volume's side keeps in that module too.
 *
 * The state is `__fixtures__/volume-state/<id>.json`, the root's state (format 4) as the engine
 * writes it after the create: at least the storage server and its volume, with made-up ids and
 * addresses, and Terraform's provider addresses (`registry.terraform.io/...`), which OpenTofu reads
 * as its own. A provider that declares a volume without it fails here. Each case's name starts with
 * the provider's id, so `-t <id>` selects it.
 *
 * The engine cases download the providers' Terraform providers, so they run only with
 * `OPSCREW_IT=1`; binaries come from `OPSCREW_TOFU_BIN` / `OPSCREW_TERRAFORM_BIN` or `PATH`.
 */
import { access, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { NodeCommandRunner } from "@opscrew/core";
import { detectEngines } from "@opscrew/iac-engine";
import type { CloudProvider } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { testContext } from "../__fixtures__/plans";
import { STORAGE_SERVER, storagePlan } from "./__fixtures__/storage-server";
import { renderInfra, serverResourceAddress } from "./index";

/** The state fixtures' folder. */
const STATES = fileURLToPath(new URL("./__fixtures__/volume-state/", import.meta.url));

/** The providers whose declaration has a volume. */
const VOLUME_PROVIDERS = CLOUD_PROVIDER_DECLARATIONS.filter(
  ({ volume }) => volume !== undefined,
).map(({ id }) => id as CloudProvider);
if (VOLUME_PROVIDERS.length === 0) {
  console.warn(
    "[iac-templates] no storage server's replacement to plan: no provider declares a volume yet.",
  );
}

const stateFile = (id: CloudProvider) => join(STATES, `${id}.json`);

/** What these tests read of `show -json`'s plan. */
interface ShownPlan {
  resource_changes?: {
    address: string;
    module_address?: string;
    type: string;
    name: string;
    change: { actions: string[] };
  }[];
  configuration: {
    root_module: {
      module_calls?: Record<
        string,
        { module: { outputs?: Record<string, { expression: { references?: string[] } }> } }
      >;
    };
  };
}

const runIt = process.env.OPSCREW_IT === "1";
const detected = runIt ? await detectEngines() : [];
const NETWORK_ERROR =
  /dial tcp|no such host|i\/o timeout|connection (?:refused|reset)|network is unreachable|TLS handshake|context deadline exceeded|could not connect/i;

describe("a storage server's replacement keeps its volume", () => {
  it("has state fixtures only for providers that declare a volume", async () => {
    const files = await readdir(STATES).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const declared = new Set(VOLUME_PROVIDERS.map((id) => `${id}.json`));
    expect(files.filter((file) => !declared.has(file))).toEqual([]);
  });

  for (const id of VOLUME_PROVIDERS) {
    it(`${id} declares a volume, so it has its state fixture`, async () => {
      await expect(
        access(stateFile(id)),
        `add __fixtures__/volume-state/${id}.json, the state a create of the storage-server root leaves`,
      ).resolves.toBeUndefined();
    });
  }

  /**
   * Providers whose Terraform provider calls the live API during configure or plan even with
   * `-refresh=false` (UpCloud `GET /1.3/account`, IONOS `data.ionoscloud_image`, OVHcloud
   * `data.ovh_cloud_instance_flavors` / `images`); their server-replacement check moves to the live
   * list (076 tasks.md Wave 5).
   */
  const NEEDS_LIVE_API_AT_PLAN = new Set<CloudProvider>(["upcloud", "ionos", "ovhcloud"]);

  for (const name of ["tofu", "terraform"] as const) {
    const engine = detected.find((d) => d.name === name && d.supported);
    const bin = engine?.binary ?? name;
    for (const id of VOLUME_PROVIDERS) {
      it.skipIf(!engine || NEEDS_LIVE_API_AT_PLAN.has(id))(
        `${id}: plans the storage server's replacement offline with no delete or replace of its volume, with ${name}`,
        async (test) => {
          const state = await readFile(stateFile(id), "utf8");
          const plan = storagePlan({
            provider: id,
            app: { provider: id, domain: "shop.example.com" },
            dns: { provider: "none", proxied: false },
          });
          const root = await mkdtemp(join(tmpdir(), `opscrew-storage-replace-${name}-${id}-`));
          for (const file of renderInfra(plan, testContext())) {
            const target = join(root, file.path);
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, file.content);
          }
          const cwd = join(root, "opscrew/infra/prod");
          await writeFile(join(cwd, "terraform.tfstate"), state);
          const runner = new NodeCommandRunner();
          const init = await runner.run(bin, ["init", "-input=false", "-no-color"], { cwd });
          if (init.exitCode !== 0 && NETWORK_ERROR.test(init.stdout + init.stderr)) {
            test.skip(
              `${name} could not download the providers (network needed): ${init.stderr.trim().split("\n")[0]}`,
            );
          }
          expect(init.exitCode, init.stdout + init.stderr).toBe(0);
          const server = serverResourceAddress(plan, STORAGE_SERVER) ?? "";
          const placeholderFor = (variable: string): string => {
            // scaleway-sdk-go validates key and UUID syntax during provider configure even with -refresh=false.
            if (variable === "SCW_ACCESS_KEY") return `SCW${"X".repeat(17)}`;
            if (variable === "SCW_SECRET_KEY" || variable === "SCW_DEFAULT_PROJECT_ID") {
              return "00000000-0000-0000-0000-000000000001";
            }
            return "x".repeat(64);
          };
          const planned = await runner.run(
            bin,
            [
              "plan",
              "-refresh=false",
              "-input=false",
              "-lock=false",
              "-no-color",
              `-replace=${server}`,
              "-out=replace.tfplan",
            ],
            {
              cwd,
              env: {
                ...process.env,
                ...Object.fromEntries(
                  cloudProvider(id).credentials.envVars.map((variable) => [
                    variable,
                    placeholderFor(variable),
                  ]),
                ),
              },
            },
          );
          expect(planned.exitCode, planned.stdout + planned.stderr).toBe(0);
          const shown = await runner.run(bin, ["show", "-json", "-no-color", "replace.tfplan"], {
            cwd,
          });
          expect(shown.exitCode, shown.stderr).toBe(0);
          const { resource_changes: changes = [], configuration } = JSON.parse(
            shown.stdout,
          ) as ShownPlan;
          expect(
            changes.find((change) => change.address === server)?.change.actions,
            `${server} is replaced`,
          ).toEqual(expect.arrayContaining(["delete", "create"]));
          const calls = Object.entries(configuration.root_module.module_calls ?? {}).filter(
            ([call]) => call.startsWith("volume_"),
          );
          expect(calls.length, "the root has the volume's module").toBeGreaterThan(0);
          for (const [call, { module }] of calls) {
            const named = module.outputs?.volume_id?.expression.references ?? [];
            const volume = changes.filter(
              ({ module_address, type, name }) =>
                module_address === `module.${call}` && named.includes(`${type}.${name}`),
            );
            expect(volume.length, `module.${call}'s volume_id names its volume`).toBeGreaterThan(0);
            for (const { address, change } of volume) {
              expect(change.actions, `${address} is kept`).not.toContain("delete");
            }
          }
        },
        300_000,
      );
    }
  }
});
