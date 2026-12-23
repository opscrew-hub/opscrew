import type { DeployPlan } from "@opscrew/plan-schema";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mailServerPlan, testCloudflare, testContext } from "../__fixtures__/plans";
import { renderInfra } from "./index";

const MAIL_ONLY = [25, 110, 143, 465, 587, 993, 995, 4190];

function render(plan: DeployPlan, cloudflare: boolean) {
  const files = renderInfra(plan, testContext(cloudflare ? { cloudflare: testCloudflare() } : {}));
  const content = (suffix: string) =>
    files.find(({ path }) => path.endsWith(`prod/${suffix}`))?.content ?? "";
  return {
    main: content("main.tf"),
    tfvars: JSON.parse(content("terraform.tfvars.json")) as Record<string, unknown>,
  };
}

describe("infrastructure of a mail server (103)", () => {
  let restore: () => void;
  beforeEach(() => {
    restore = setMailServerEnabledForTests(true);
  });
  afterEach(() => restore());

  it("opens mailcow's documented ports in the cloud firewall, the web ones once", () => {
    const { main, tfvars } = render(mailServerPlan(), true);
    expect(tfvars.public_ports).toEqual(MAIL_ONLY.map((port) => ({ port, protocol: "tcp" })));
    expect(tfvars.http_allowed_cidrs).toEqual(["0.0.0.0/0", "::/0"]);
    expect(main).toMatch(/public_ports\s+= var\.public_ports/);
  });

  it("points the mail server's name straight at the server, never proxied", () => {
    const { main, tfvars } = render(mailServerPlan(), true);
    expect(main).toContain('module "dns"');
    expect(tfvars).toMatchObject({ domain: "mail.example.com", proxied: false, www: false });
  });

  it("creates no DNS record when the user manages the DNS", () => {
    expect(render(mailServerPlan({ dns: "none" }), false).main).not.toContain('module "dns"');
  });

  it("renders only the address record for a server the user owns", () => {
    const { main } = render(mailServerPlan({ provider: "own" }), true);
    expect(main).toContain('module "dns"');
    expect(main).not.toContain('module "server"');
  });
});
