/** The release command on Google Cloud (feature 104): its job, and what an app without one gets. */
import { describe, expect, it } from "vitest";
import { RELEASE } from "./__fixtures__/release";
import { deployProgram } from "./compute-engine";
import { GCP_MANAGED_PROVIDER } from "./index";
import { serverReleaseProgram } from "./release";

const target = (compute: string) =>
  GCP_MANAGED_PROVIDER.applyOverrides?.({
    target: GCP_MANAGED_PROVIDER.designTarget?.({
      facts: { appKind: "fullstack", languages: ["typescript"], services: [], cronJobs: [] },
      requirements: {
        region: "us-east",
        expectedMonthlyUsers: "1k-10k",
        uptime: "standard",
        dataCriticality: "important",
        budgetMonthly: { amount: 200, currency: "USD" },
      },
      preset: "balanced",
    }).target,
    setFlags: [`compute=${compute}`],
  }).target;
const APP = {
  appName: "shop",
  environment: "prod",
  githubRepo: "acme/shop",
  secretNames: ["API_KEY"],
};
const render = (compute: string, more: object = {}) =>
  new Map(
    GCP_MANAGED_PROVIDER.renderHcl?.({ ...APP, target: target(compute), ...more }).map(
      ({ path, content }) => [path, content],
    ),
  );

describe("the release command on Google Cloud (feature 104)", () => {
  it("is one job as the app itself on Cloud Run, which alone the deploy may start and read", () => {
    const [without, files] = [render("cloud-run"), render("cloud-run", { release: RELEASE })];
    const added = [...files].filter(([name, content]) => without.get(name) !== content);
    expect(added.map(([name]) => name)).toEqual(["release.tf"]);
    const hcl = files.get("release.tf") ?? "";
    expect(hcl).toContain("service_account = google_service_account.runtime.email");
    expect(hcl).toMatch(/max_retries\s+= 0/);
    expect(hcl).toMatch(/timeout\s+= "1800s"/);
    expect(hcl.match(/role\s+= .*/g)).toEqual([
      expect.stringContaining("roles/run.developer"),
      expect.stringContaining("roles/logging.viewAccessor"),
    ]);
    const job = /resource "google_cloud_run_v2_job" "release" \{\n\s+name\s+= "([^"]+)"/.exec(
      hcl,
    )?.[1];
    expect(hcl).toContain(`resource.labels.job_name = \\"${job}\\"`);
  });

  it("changes nothing of the infrastructure for a server, whose own deploy runs it", () => {
    expect(render("compute-engine", { release: RELEASE })).toEqual(render("compute-engine"));
  });

  it.each(["cloud-run", "compute-engine"])(
    "puts nothing into the workflow on %s that GitHub would evaluate",
    (compute) => {
      const of = (more: object) =>
        GCP_MANAGED_PROVIDER.renderWorkflow?.({
          ...APP,
          target: target(compute),
          ...more,
        } as Parameters<NonNullable<typeof GCP_MANAGED_PROVIDER.renderWorkflow>>[0]).content ?? "";
      const text = of({ release: RELEASE });
      expect(text).toContain("# core's own part");
      expect(text).not.toContain("--to=${{ secrets.X }}");
      expect(of({})).not.toMatch(/release command|releaseCommand/);
    },
  );

  it("is the start of a server's program as far as the image, and then the command", () => {
    const program = serverReleaseProgram(deployProgram(), RELEASE);
    expect(program.indexOf('"pull", "app"')).toBeLessThan(program.indexOf("status = in_compose("));
    expect(program).not.toContain('"up", "-d"');
    // Its values are in a file of its own: a deploy that still waits for its app moves next.json.
    expect(program).toContain('write("release.json"');
    expect(program).not.toContain('"next.json"');
    // The deploy program restarts Caddy only when it finds another Caddyfile there.
    expect(program).not.toContain('write("Caddyfile"');
    expect(deployProgram()).toContain('caddy = write("Caddyfile"');
    expect(() => serverReleaseProgram("print()", RELEASE)).toThrow(/doesn't pull the new image/);
  });
});
