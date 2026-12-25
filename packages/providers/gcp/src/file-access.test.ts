/**
 * The bucket OpsCrew makes for an app's files on Google Cloud, and the app's two ways into it
 * (feature 109): Google's own client as the account the app runs as, or an S3 client with a key.
 */
import { describe, expect, it } from "vitest";
import {
  applyGcpOverrides,
  designGcpTarget,
  GCP_MANAGED_PROVIDER,
  gcpBucketMonthlyUsd,
  renderGcpHcl,
} from "./index";

const requirements = {
  region: "us-east",
  expectedMonthlyUsers: "1k-10k",
  uptime: "standard",
  dataCriticality: "important",
  budgetMonthly: { amount: 200, currency: "USD" },
};
const facts = { appKind: "fullstack", languages: ["python"], services: [], cronJobs: [] };
const FILES = { browserUploads: false, storageGb: 50, egressGbPerMonth: 250 };

type Input = Parameters<typeof designGcpTarget>[0];
type Bucket = NonNullable<Input["appBucket"]>;

function design(bucket: Partial<Bucket> = {}, sets: string[] = [], domain?: string) {
  const { target } = designGcpTarget({
    facts,
    requirements: { ...requirements, ...(domain === undefined ? {} : { domain }) },
    preset: "balanced",
    appBucket: { ...FILES, ...bucket },
  } as unknown as Input);
  return applyGcpOverrides(target, sets).target;
}

type Context = Partial<Parameters<typeof renderGcpHcl>[0]>;

function render(target: ReturnType<typeof design>, more: Context = {}) {
  const files = renderGcpHcl({
    appName: "shop",
    environment: "prod",
    target,
    github: { owner: "acme", repo: "shop", environmentName: "prod" },
    ...more,
  });
  const text = (name: string) => files.find(({ path }) => path === name)?.content ?? "";
  return {
    storage: text("storage.tf"),
    outputs: text("outputs.tf"),
    all: files.map(({ content }) => content).join("\n"),
  };
}

const block = (hcl: string, type: string, name: string) =>
  hcl.split(`resource "${type}" "${name}" {`)[1]?.split("\n}\n")[0] ?? "";

describe("109 the app's bucket on Google Cloud", () => {
  it("lets Google's own client in as the account the app runs as, and nobody else", () => {
    const { storage, outputs, all } = render(design());
    expect(block(storage, "google_storage_bucket_iam_member", "runtime_object_user")).toMatch(
      /role\s+= "roles\/storage\.objectUser"\n\s+member\s+= "serviceAccount:\$\{google_service_account\.runtime\.email\}"/,
    );
    expect(storage.match(/_iam_member"/g)).toHaveLength(1);
    expect(all).not.toMatch(/hmac|service_account_key"|serviceAccountTokenCreator/);
    expect(outputs).not.toContain("files_key");
  });

  it("lets that account sign links only for an app that signs them, and only as itself", () => {
    const signs = block(
      render(design({ signsLinks: true })).storage,
      "google_service_account_iam_member",
      "runtime_signs_links",
    );
    expect(signs).toContain("service_account_id = google_service_account.runtime.name");
    expect(signs).toContain('"roles/iam.serviceAccountTokenCreator"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL
    expect(signs).toContain('"serviceAccount:${google_service_account.runtime.email}"');
  });

  it("gives an S3 client an account of its own for this bucket alone, and leaves the key out", () => {
    const { storage, outputs, all } = render(design({ s3Key: true, signsLinks: true }));
    expect(block(storage, "google_service_account", "files")).toMatch(/account_id\s+= "files-/);
    const user = block(storage, "google_storage_bucket_iam_member", "files_object_user");
    expect(user).toContain("bucket = google_storage_bucket.app.name");
    expect(user).toContain('role   = "roles/storage.objectUser"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL
    expect(user).toContain('"serviceAccount:${google_service_account.files.email}"');
    // The app's own account needs neither the bucket nor the right to sign.
    expect(storage).not.toMatch(/runtime_object_user|runtime_signs_links/);
    expect(all).not.toMatch(/"google_storage_hmac_key"|"google_service_account_key"/);
    expect(outputs).toContain(
      'output "files_key_account" {\n  value = google_service_account.files.email\n}',
    );
    // The approved plan names what comes after it.
    expect(outputs).toMatch(/output "opscrew_files_key" \{\n\s+value = "OpsCrew makes an HMAC key/);
  });

  it("names a new bucket from the project, the region and the app, the same each time", () => {
    const { storage } = render(design());
    expect(storage).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL
      'name                        = "opscrew-files-${substr(sha256("${var.project_id}/${var.region}/shop-prod"), 0, 40)}"',
    );
  });

  it("keeps the name and the rights of a bucket that is there", () => {
    const { storage } = render(design({ existing: true, s3Key: true }));
    expect(storage).toMatch(/name\s+= "opscrew-shop-prod-assets-[0-9a-f]{6}"/);
    expect(storage).toContain("runtime_object_user");
    expect(storage).toContain("files_object_user");
  });

  it("ends uploads that nobody finished after a week, and keeps no public door", () => {
    const { storage } = render(design());
    expect(storage).toMatch(
      /lifecycle_rule \{\n\s+condition \{\n\s+age\s+= 7\n\s+\}\n\s+action \{\n\s+type = "AbortIncompleteMultipartUpload"/,
    );
    expect(storage).toMatch(/public_access_prevention\s+= "enforced"/);
    expect(storage).toMatch(/uniform_bucket_level_access = true/);
    expect(storage).toMatch(/force_destroy\s+= false/);
    expect(render(design(), { fileRules: { yours: true } }).storage).not.toContain(
      "lifecycle_rule {",
    );
  });

  it.each([
    ["the domain behind the load balancer", [], "shop.example.com", ['"https://shop.example.com"']],
    [
      "the domain and Cloud Run's address without one",
      ["edge.service=cloud-run-default-tls"],
      "shop.example.com",
      ['"https://shop.example.com"', "google_cloud_run_v2_service.app.uri"],
    ],
    ["Cloud Run's address", [], undefined, ["google_cloud_run_v2_service.app.uri"]],
    [
      "a server's address",
      ["compute=compute-engine"],
      undefined,
      // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL
      ['"http://${local.app_endpoint}"'],
    ],
  ] as const)("takes browser uploads only from %s", (_what, sets, domain, origins) => {
    const target = design({ browserUploads: true }, [...sets], domain);
    const context = domain === undefined ? {} : { domain };
    const { storage } = render(target, context);
    expect(storage).toContain(`origin          = [${origins.join(", ")}]`);
    expect(storage).not.toContain('"*"');
    expect(
      render({ ...target, components: design({}, [...sets], domain).components }, context).storage,
    ).not.toContain("cors {");
  });

  it("changes no byte of a bucket the app isn't connected to", () => {
    const target = design();
    const old = {
      service: "cloud-storage",
      why: "x",
      monthlyCostUsd: 0.5,
      config: {},
      alternatives: [],
    };
    const { storage, outputs } = render({
      ...target,
      components: { ...target.components, storage: old },
    });
    expect(storage).toMatchSnapshot();
    expect(outputs).not.toContain("files_key");
  });

  it("leaves a bucket whose app went back to its own storage its name, without a way in", () => {
    const target = design({ s3Key: true });
    const storage = target.components.storage;
    if (storage === undefined) throw new Error("no bucket");
    storage.config = { ...storage.config, appAccess: false };
    const files = render(target);
    expect(files.storage).toContain("opscrew-files-");
    expect(files.storage).not.toMatch(/files_object_user|_signs_links|cors \{/);
    expect(files.storage).not.toMatch(/runtime_object_user|google_storage_bucket_iam_member/);
    expect(files.outputs).not.toContain("files_key_account");
  });
});

describe("109 what the bucket costs and what can be set", () => {
  it("lets the user say that the app signs links", () => {
    const signs = design({}, ["storage.signsLinks=true"]);
    expect(signs.components.storage?.config.signsLinks).toBe(true);
    expect(render(signs).storage).toContain("runtime_signs_links");
    expect(() => design({}, ["storage.signsLinks=maybe"])).toThrow(/true or false/);
    expect(() => design({}, ["storage.other=1"])).toThrow(/storage\.signsLinks/);
  });

  it("prices the files, their requests and what is sent", () => {
    // 50 GB stored at $0.02, a request a MB, and 250 GB sent at $0.12.
    expect(gcpBucketMonthlyUsd(FILES, "us-central1")).toBe(31.35);
    const bigger = design({}, ["storage.storageGb=500"]);
    expect(bigger.components.storage?.monthlyCostUsd).toBeGreaterThan(40);
    expect(bigger.components.storage?.why).toContain("500 GB stored");
  });

  it("is only what it holds once the app no longer uses it, with no key", () => {
    const { storage } = design({ s3Key: true, connected: false }).components;
    expect(storage?.config).toMatchObject({ appAccess: false, s3Key: false, ownName: true });
    expect(storage?.monthlyCostUsd).toBeCloseTo(1 + 0.25, 2);
    expect(storage?.why).toMatch(/no longer uses.*50 GB/);
    const bigger = design({ connected: false }, ["storage.storageGb=500"]).components.storage;
    expect(bigger?.why).toMatch(/no longer uses.*500 GB/);
    expect(() => design({ connected: false }, ["storage.appAccess=true"])).toThrow(/storageGb/);
  });

  it("takes the sizes and the kind of client, and nothing else", () => {
    expect(design({}, ["storage.s3Key=true"]).components.storage?.config.s3Key).toBe(true);
    expect(() => design({}, ["storage.appAccess=false"])).toThrow(/storage\.storageGb/);
    expect(() => design({}, ["storage.storageGb=lots"])).toThrow(/number of GB/);
    expect(() => design({}, ["storage.s3Key=maybe"])).toThrow(/true or false/);
  });

  it("designs a bucket through the provider's contract only when asked for one", () => {
    const ask = (appBucket?: Bucket) =>
      GCP_MANAGED_PROVIDER.designTarget?.({
        facts,
        requirements,
        ...(appBucket === undefined ? {} : { appBucket }),
      } as never).target as ReturnType<typeof design>;
    expect(ask().components.storage).toBeUndefined();
    expect(ask(FILES).components.storage).toMatchObject({
      service: "cloud-storage",
      config: { appAccess: true, ownName: true, s3Key: false, signsLinks: false },
    });
  });
});
