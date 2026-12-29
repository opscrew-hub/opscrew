// ADR 0041 D5, D7: plan-schema reads the cloud server providers' ids and images from the
// declarations' generated copy in `@opscrew/contracts`, and still refuses every other id.
import { readdir, readFile } from "node:fs/promises";
import {
  CLOUD_PROVIDER_DECLARATIONS,
  CLOUD_PROVIDER_IDS,
  type CloudProviderId,
} from "@opscrew/contracts";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  type CloudProvider,
  CloudProviderSchema,
  DEFAULT_IMAGES,
  DeployPlanSchema,
  type DeployProvider,
  parseArtifact,
  RequirementsSchema,
  type VpsProvider,
  VpsProviderSchema,
} from "./index";

const SRC = new URL("./", import.meta.url);
const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixture = (name: string) => readFile(new URL(name, FIXTURES), "utf8");

/** Ids that name no built-in cloud server provider: a made-up one, and one with no package here. */
const UNKNOWN_IDS = ["nosuchcloud", "exoscale"];

describe("the cloud server providers' ids", () => {
  it("come from the declarations, in their order, with own after them", () => {
    expect(CloudProviderSchema.options).toEqual([...CLOUD_PROVIDER_IDS]);
    expect(VpsProviderSchema.options).toEqual([...CLOUD_PROVIDER_IDS, "own"]);
  });

  it("keep their literal types", () => {
    expectTypeOf<CloudProvider>().toEqualTypeOf<CloudProviderId>();
    expectTypeOf<VpsProvider>().toEqualTypeOf<CloudProviderId | "own">();
    expectTypeOf<DeployProvider>().toEqualTypeOf<
      | CloudProviderId
      | "own"
      | "portainer"
      | "localhost"
      | "cloudflare-workers"
      | "github-pages"
      | "hosting"
      | "aws"
      | "azure"
      | "gcp"
      | "kubernetes"
    >();
  });

  it("refuse an id that names no built-in provider, in a plan and in requirements", async () => {
    const plan = parseArtifact("plan", await fixture("plan.yaml"), "fixture");
    const requirements = parseArtifact(
      "requirements",
      await fixture("requirements.yaml"),
      "fixture",
    );
    for (const id of UNKNOWN_IDS) {
      const planResult = DeployPlanSchema.safeParse({
        ...plan,
        target: { ...plan.target, provider: id },
      });
      expect(planResult.success, id).toBe(false);
      expect(
        planResult.error?.issues.map((i) => i.path.join(".")),
        id,
      ).toEqual(["target.provider"]);
      const requirementsResult = RequirementsSchema.safeParse({ ...requirements, provider: id });
      expect(requirementsResult.success, id).toBe(false);
      expect(
        requirementsResult.error?.issues.map((i) => i.path.join(".")),
        id,
      ).toEqual(["provider"]);
    }
  });
});

describe("DEFAULT_IMAGES", () => {
  it("is each declaration's default image, by id", () => {
    expect(DEFAULT_IMAGES).toEqual(
      Object.fromEntries(CLOUD_PROVIDER_DECLARATIONS.map((d) => [d.id, d.defaultImage])),
    );
    expect(Object.keys(DEFAULT_IMAGES)).toEqual(CloudProviderSchema.options);
    expectTypeOf(DEFAULT_IMAGES).toEqualTypeOf<Readonly<Record<CloudProvider, string>>>();
  });
});

describe("plan-schema's sources", () => {
  // The object-storage enums name storage services, which happen to share a provider's id.
  const OBJECT_STORAGE_ENUM =
    /^\s*(?:provider: z\.enum\(\["r2", |export type BackupsBucketProvider = "r2" \| )/;

  it("name no cloud server provider's id outside the object-storage enums", async () => {
    const id = new RegExp(`\\b(?:${CLOUD_PROVIDER_IDS.join("|")})\\b`);
    const files = (await readdir(SRC)).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    expect(files).toContain("enums.ts");
    const contents = await Promise.all(
      files.map(async (file) => ({ file, text: await readFile(new URL(file, SRC), "utf8") })),
    );
    const named: string[] = [];
    for (const { file, text } of contents) {
      const lines = text.split("\n");
      lines.forEach((line, index) => {
        if (id.test(line) && !OBJECT_STORAGE_ENUM.test(line)) {
          named.push(`${file}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(named).toEqual([]);
  }, 15_000);
});
