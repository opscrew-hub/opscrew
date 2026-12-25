/** The release command on Azure (feature 104): its job, and what an app without one gets. */
import { describe, expect, it } from "vitest";
import { DATA_TASK } from "./__fixtures__/data-task";
import { RELEASE } from "./__fixtures__/release";
import { AZURE_MANAGED_PROVIDER } from "./index";

const OWN = "network.dataSubnetCidr=10.42.14.0/27";
const target = (...sets: string[]) =>
  AZURE_MANAGED_PROVIDER.applyOverrides?.({
    target: AZURE_MANAGED_PROVIDER.designTarget?.({
      facts: { appKind: "fullstack", services: [{ kind: "postgres", evidence: ["pg"] }] },
      requirements: { region: "us-east", dnsProvider: "none" },
      preset: "lean",
    }).target,
    setFlags: sets,
  }).target;
const APP = { appName: "shop", environment: "prod", githubRepo: "acme/shop", containerPort: 8080 };
const render = (design: unknown, more: object = {}) =>
  new Map(
    AZURE_MANAGED_PROVIDER.renderHcl?.({ ...APP, target: design, ...more }).map(
      ({ path, content }) => [path, content],
    ),
  );
const changed = (design: unknown, more: object = {}) => {
  const without = render(design, more);
  return [...render(design, { ...more, release: RELEASE })]
    .filter(([name, content]) => without.get(name) !== content)
    .map(([name]) => name)
    .sort();
};
const count = (text: string, what: string) => text.split(what).length - 1;

describe("the release command on Azure (feature 104)", () => {
  it("is one job as the app itself in the app's environment on Container Apps", () => {
    const design = target("compute=container-apps");
    expect(changed(design)).toEqual(["release.tf"]);
    const hcl = render(design, { release: RELEASE }).get("release.tf") ?? "";
    expect(hcl).toContain("azurerm_container_app_environment.app.id");
    expect(hcl).toContain("identity_ids = [azurerm_user_assigned_identity.runtime.id]");
    expect(hcl).toMatch(/replica_retry_limit\s+= 0/);
    // Of the deploy's rights, the job's alone and reading the logs.
    expect(hcl.match(/role_definition_name = .*/g)).toEqual([
      'role_definition_name = "Container Apps Jobs Contributor"',
      'role_definition_name = "Log Analytics Reader"',
    ]);
  });

  it("shares the data task's environment on App Service, or has that one to itself", () => {
    const design = target("compute=app-service", OWN);
    const all = (more: object) =>
      [...render(design, { ...more, release: RELEASE }).values()].join("\n");
    const environment = 'resource "azurerm_container_app_environment"';
    expect(count(all({ dataTask: DATA_TASK }), environment)).toBe(1);
    expect(count(all({}), environment)).toBe(1);
    expect(count(all({}), 'resource "azurerm_subnet" "data_task"')).toBe(1);
  });

  it("changes nothing of the infrastructure for a server, whose own deploy runs it", () => {
    expect(changed(target("compute=vm-compose"))).toEqual([]);
    expect(changed(target("compute=vm-compose", OWN), { dataTask: DATA_TASK })).toEqual([]);
  });

  it.each(["container-apps", "app-service", "vm-compose"])(
    "puts nothing into the workflow on %s that GitHub would evaluate",
    (compute) => {
      const input = { ...APP, target: target(`compute=${compute}`, OWN), secretNames: ["API_KEY"] };
      const of = (more: object) =>
        AZURE_MANAGED_PROVIDER.renderWorkflow?.({ ...input, ...more } as Parameters<
          NonNullable<typeof AZURE_MANAGED_PROVIDER.renderWorkflow>
        >[0]).content ?? "";
      const text = of({ release: RELEASE });
      expect(text).toContain("# core's own part");
      expect(text).not.toContain("--to=${{ secrets.X }}");
      expect(of({})).not.toMatch(/release command|releaseCommand/);
    },
  );

  it.each(["container-apps", "app-service"])(
    "signs in again before the new version, and before the one before it is put back, on %s",
    (compute) => {
      const input = { ...APP, target: target(`compute=${compute}`, OWN) };
      const of = (more: object) =>
        (
          AZURE_MANAGED_PROVIDER.renderWorkflow?.({ ...input, ...more } as Parameters<
            NonNullable<typeof AZURE_MANAGED_PROVIDER.renderWorkflow>
          >[0]).content ?? ""
        ).match(/(?<=\n {6}- name: ).*/g) ?? [];
      const names = of({ release: RELEASE });
      const start = names.findIndex((name) => name.startsWith("Deploy the image"));
      expect(names.slice(start - 1)).toEqual([
        "Sign in to Azure again",
        names[start],
        "Sign in to Azure again",
        "Put the version before it back",
      ]);
      expect(of({})).not.toContain("Sign in to Azure again");
    },
  );

  it("is refused on App Service without an environment for it", () => {
    const design = target("compute=app-service");
    expect(() => render(design, { release: RELEASE })).toThrow(
      /without a Container Apps environment/,
    );
    const services = AZURE_MANAGED_PROVIDER.appServices?.({ target: design });
    expect(services?.releaseCommand?.hint).toContain(OWN);
  });
});
