import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { homePlan, testContext, testPlan } from "../../__fixtures__/plans";
import { renderEdgeSite } from "../../runtime";
import { nativePlan } from "../../workflow/__fixtures__/native-servers";
import { renderAddonProxySite } from "../addon-proxy";
import { localhostPlan } from "./localhost";

/** One site file of the nginx edge and the combination it is of. */
export interface NginxSiteFile {
  name: string;
  content: string;
}

const DOMAIN = "shop.example.com";

/** The servers an app can be on, each as its fixture has it. */
const SERVERS: Record<string, () => DeployPlan> = {
  created: () => testPlan({ domain: DOMAIN }),
  own: () => testPlan({ provider: "own", domain: DOMAIN }),
  "another app's": () => {
    const plan = testPlan({ provider: "own", domain: DOMAIN });
    return DeployPlanSchema.parse({
      ...plan,
      target: { ...plan.target, shares: { app: "blog", provider: "hetzner" } },
    });
  },
  tunnel: () => testPlan({ provider: "own", access: "tunnel", domain: DOMAIN }),
  home: () => homePlan(),
  game: () => {
    const plan = nativePlan("hetzner");
    return { ...plan, dns: { ...plan.dns, provider: "cloudflare", zone: "example.com" } };
  },
  "no domain": () => testPlan(),
  "this computer": () => localhostPlan(),
};

/** What stands in front of the server: parts of `dns` and `security`. */
const FRONTS: Record<string, { dns: object; httpAllowedFrom: "edge" | "any" }> = {
  "as is": { dns: {}, httpAllowedFrom: "edge" },
  "only Cloudflare": { dns: { proxied: true }, httpAllowedFrom: "edge" },
  "Cloudflare and everyone": { dns: { proxied: true }, httpAllowedFrom: "any" },
  "nothing in front": { dns: { proxied: false, www: true }, httpAllowedFrom: "any" },
  Fastly: { dns: { provider: "bunny", proxied: true, edge: "fastly" }, httpAllowedFrom: "edge" },
  "Bunny.net": { dns: { provider: "bunny", proxied: true }, httpAllowedFrom: "edge" },
  Gcore: { dns: { provider: "gcore", proxied: true }, httpAllowedFrom: "edge" },
};

const page = (gate: object) => ({
  deploy: { strategy: "recreate", drainSeconds: 30 },
  adminPorts: [
    { name: "dashboard", port: 8080, public: { hostname: "admin.example.com", ...gate } },
    { name: "queues", port: 8081, public: { hostname: "queues.example.com", ...gate } },
  ],
});

/** What else a plan can ask of its site. */
const WISHES: Record<string, { plan?: object; security?: object; additions?: boolean }> = {
  plain: {},
  "pages for addresses": { plan: page({ allowedCidrs: ["203.0.113.10/32", "2001:db8::/48"] }) },
  "pages behind Access": {
    plan: page({ cloudflareAccess: { allowedEmails: ["ops@example.com"] } }),
  },
  canary: { plan: { scaling: { canary: { enabled: true } } } },
  password: { security: { basicAuth: { username: "preview" } } },
  "encrypted data": { plan: { dataEncryption: { backing: "file", sizeGb: 20 } } },
  additions: { additions: true },
};

/**
 * Every site file the nginx edge gets from the combinations above that a plan may have, with the
 * file it has before its first certificate, and an add-on's on the same server. Each is alone on
 * the server, so it can count on nothing another app's file defines.
 */
export function nginxSiteFiles(): NginxSiteFile[] {
  const files: NginxSiteFile[] = [];
  const context = testContext({
    acmeEmail: "ops@example.com",
    cloudflareRanges: ["173.245.48.0/20", "2400:cb00::/32"],
  });
  for (const [server, base] of Object.entries(SERVERS)) {
    for (const [front, { dns, httpAllowedFrom }] of Object.entries(FRONTS)) {
      for (const [wish, { plan: more, security, additions }] of Object.entries(WISHES)) {
        const plan = base();
        const asked = DeployPlanSchema.safeParse({
          ...plan,
          ...more,
          target: { ...plan.target, edge: "nginx" },
          dns: { ...plan.dns, ...dns },
          security: { ...plan.security, ...security, httpAllowedFrom },
        });
        if (!asked.success) continue;
        const name = `${server}, ${front}, ${wish}`;
        const sites = renderEdgeSite(asked.data, {
          ...context,
          ...(additions ? { additions } : {}),
          ...(server === "this computer" ? { localhost: { hostname: "shop.localhost" } } : {}),
        });
        for (const { path, content } of sites) {
          files.push({ name: `${name}: ${path.slice(path.lastIndexOf("/") + 1)}`, content });
        }
        if (server === "this computer") continue;
        for (const { filename, content } of renderAddonProxySite({
          plan: asked.data,
          name: "opscrew-gitea",
          label: "Gitea",
          hostname: "git.example.com",
          upstream: "opscrew-gitea:3000",
          maxBodyMb: 512,
          ctx: context,
        })) {
          files.push({ name: `${name}: ${filename}`, content });
        }
      }
    }
  }
  return files;
}
