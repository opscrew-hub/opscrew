import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { Redactor } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import {
  CLOUD_PROVIDERS,
  type CloudProviderWithTokenSteps,
  formatCredentialFix,
  listTokenSteps,
} from "./index";

/**
 * Golden `texts.init.fix` strings captured from `main` before adding `tokenSteps` (issue #426).
 * Every built-in provider's terminal credential fix must remain byte-for-byte identical to these.
 */
export const GOLDEN_INIT_FIX: Readonly<Record<string, string>> = {
  hetzner:
    "Create a Read & Write API token in the Hetzner Cloud Console (https://console.hetzner.cloud/ → your project → Security → API tokens) and set it as HCLOUD_TOKEN.",
  digitalocean:
    "Create a personal access token with custom scopes at https://cloud.digitalocean.com/account/api/tokens, select these scopes (account:read, regions:read, sizes:read, actions:read, droplet:create, droplet:read, droplet:update, droplet:delete, ssh_key:create, ssh_key:read, ssh_key:delete, firewall:create, firewall:read, firewall:update, firewall:delete, tag:create, tag:read, tag:delete, image:create, image:read, snapshot:read, block_storage:create, block_storage:read, block_storage:update, block_storage:delete, block_storage_action:create), and set DIGITALOCEAN_TOKEN to it.",
  contabo:
    "Create the API credentials in Contabo's Customer Control Panel (https://new.contabo.com/account/security, Account → Security): the client id, the client secret, the API user (your login email) and the API password. Set them as CNTB_OAUTH2_CLIENT_ID, CNTB_OAUTH2_CLIENT_SECRET, CNTB_OAUTH2_USER and CNTB_OAUTH2_PASS. Contabo has no scoped keys, so they reach your whole account.",
  ovhcloud:
    "In the OVHcloud control panel, create a service account (Identity and Access Management → Identities → Service accounts; see https://docs.ovhcloud.com/en/guides/manage-and-operate/api/manage-service-account) and give it an IAM policy on your Public Cloud project. Then set OVH_CLIENT_ID and OVH_CLIENT_SECRET to its id and secret, OVH_CLOUD_PROJECT_SERVICE to your Public Cloud project's id and OVH_ENDPOINT to ovh-eu.",
  kamatera:
    "In Kamatera's console, open API → Keys and create a key, then set KAMATERA_API_CLIENT_ID to its access key and KAMATERA_API_SECRET to its secret key. Kamatera's steps: https://www.kamatera.com/knowledgebase/how-to-deploy-terraform-on-a-kamatera-vps/. A key can't be limited: it can do everything on your Kamatera account, so a separate Kamatera account for OpsCrew is the safest.",
  linode:
    "Create a Personal Access Token at https://cloud.linode.com/profile/tokens with Linodes (Read/Write), Firewalls (Read/Write), Images (Read/Write) and Account (Read Only), then export LINODE_TOKEN.",
  vultr:
    "Create an API key at https://my.vultr.com/settings/#settingsapi, allow your machine's IP under Access Control (or Allow All IPv4/IPv6 for CI/roaming), and set VULTR_API_KEY to it.",
  scaleway:
    "Create a Scaleway API key with InstancesFullAccess and BlockStorageFullAccess on your project at https://console.scaleway.com/iam/api-keys, then export SCW_ACCESS_KEY, SCW_SECRET_KEY and SCW_DEFAULT_PROJECT_ID.",
  upcloud:
    "In UpCloud's control panel (https://hub.upcloud.com/), open Account → API tokens and create a token, then set UPCLOUD_TOKEN to it. A token acts with the rights of the account that made it and can't be limited to some resources, so make it as a sub-account limited to servers and storage, with an expiry of 90 days or less. UpCloud's page for API tokens: https://hub.upcloud.com/account/api-tokens.",
  ionos:
    'In IONOS\'s Data Center Designer, open the Token Manager (https://docs.ionos.com/cloud/set-up-ionos-cloud/management/identity-access-management/token-manager) and generate a token, best as a sub-user whose group has only the "Create Data Center", "Create Snapshot" and "Reserve IP" privileges, then set IONOS_TOKEN to it. A token can\'t be limited: it acts as the user who made it, so make it as a sub-user, and give it at most 90 days. IONOS Cloud sells to businesses only.',
  netcup:
    "Create an offline OIDC refresh token for netcup's Server Control Panel (https://www.servercontrolpanel.de/, client_id=scp, scope=openid offline_access) and set NETCUP_SCP_REFRESH_TOKEN (optionally NETCUP_SCP_USER_ID if your token does not include the numeric SCP userId). SCP tokens reach every server on your netcup account, so keep them only where OpsCrew runs.",
  proxmox:
    "Create OpsCrew's user, role and API token on your node (`pveum user add opscrew@pve`, then `pveum role add OpsCrew -privs \"VM.Allocate VM.Audit VM.Config.CPU VM.Config.Memory VM.Config.Disk VM.Config.Network VM.Config.Cloudinit VM.Config.Options VM.PowerMgmt VM.Snapshot VM.Snapshot.Rollback Pool.Audit VM.GuestAgent.Unrestricted VM.Clone Datastore.AllocateSpace Datastore.Audit SDN.Use SDN.Audit Sys.Audit\"`, then `pveum aclmod /pool/opscrew -user opscrew@pve -role OpsCrew`, then `pveum user token add opscrew@pve opscrew --privsep 0`). Set PROXMOX_VE_ENDPOINT to your node's https:// address (https://<host>:8006) and PROXMOX_VE_API_TOKEN to OpsCrew's token, opscrew@pve!opscrew=<secret> (https://docs.opscrew.dev/proxmox/#api-token).",
  ovhcloudvps:
    "Create an OVHcloud API application and consumer key at https://eu.api.ovh.com/createToken/ with access to GET /me, GET /me/payment/method, POST /order/cart, GET/POST /order/cart/*, GET /me/order/*, POST /me/order/*/pay, POST /me/order/*/payWithRegisteredPaymentMean, GET /me/notification/email/history, GET /me/notification/email/history/*, and GET/POST/PUT/DELETE /vps/* (see https://github.com/ovh/terraform-provider-ovh/blob/master/docs/guides/order_consumer_key_access_rules.md). Then set OVH_ENDPOINT=ovh-eu, OVH_APPLICATION_KEY, OVH_APPLICATION_SECRET and OVH_CONSUMER_KEY.",
};

/** Matches ALL_CAPS_SNAKE environment variable names. */
const ENV_VAR_PATTERN = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/;

/** Every environment variable declared across all built-in providers. */
const ALL_PROVIDER_ENV_VARS = [
  ...new Set(CLOUD_PROVIDERS.flatMap((provider) => provider.credentials.envVars)),
];

/** Matches a permission or scope mention in plain token steps. */
const PERMISSION_OR_SCOPE_PATTERN =
  /\b(permissions?|scopes?|scoped|read\s*&\s*write|read\/write|privileges?|access control|iam policy|role)\b/i;

describe("formatCredentialFix", () => {
  it("produces byte-identical output to main's init.fix for every built-in provider", () => {
    for (const provider of CLOUD_PROVIDERS) {
      if (Object.hasOwn(GOLDEN_INIT_FIX, provider.id)) {
        expect(formatCredentialFix(provider), provider.id).toBe(GOLDEN_INIT_FIX[provider.id]);
        expect(formatCredentialFix(provider, { includeScopeNote: true }), provider.id).toBe(
          `${GOLDEN_INIT_FIX[provider.id]}${provider.texts.init.scopeNote}`,
        );
      }
    }
    expect(Object.keys(GOLDEN_INIT_FIX).sort()).toEqual(
      CLOUD_PROVIDERS.filter((provider) => Object.hasOwn(GOLDEN_INIT_FIX, provider.id))
        .map((provider) => provider.id)
        .sort(),
    );
  });

  it("falls back to texts.init.fix when an external provider omits tokenSteps", () => {
    const external = {
      credentials: { envVars: ["EXT_TOKEN"], mode: "any" as const },
      texts: {
        init: {
          fix: "Create a token at https://example.com/tokens and set EXT_TOKEN.",
          scopeNote: " Needs read+write.",
        },
      },
    };
    expect(formatCredentialFix(external)).toBe(
      "Create a token at https://example.com/tokens and set EXT_TOKEN.",
    );
    expect(formatCredentialFix(external, { includeScopeNote: true })).toBe(
      "Create a token at https://example.com/tokens and set EXT_TOKEN. Needs read+write.",
    );
  });

  it("composes tokenSteps with envVars when fix is omitted", () => {
    const single = {
      credentials: { envVars: ["DEMO_TOKEN"], mode: "any" as const },
      texts: {
        init: {
          tokenSteps: "Create a Read & Write token at https://example.com/tokens.",
          scopeNote: "",
        },
      },
    };
    expect(formatCredentialFix(single)).toBe(
      "Create a Read & Write token at https://example.com/tokens and set it as DEMO_TOKEN.",
    );

    const multi = {
      credentials: { envVars: ["DEMO_KEY", "DEMO_SECRET"], mode: "all" as const },
      texts: {
        init: {
          tokenSteps: "Create an API key at https://example.com/keys.",
          scopeNote: " Keep it scoped.",
        },
      },
    };
    expect(formatCredentialFix(multi)).toBe(
      "Create an API key at https://example.com/keys. Set them as DEMO_KEY and DEMO_SECRET.",
    );
    expect(formatCredentialFix(multi, { includeScopeNote: true })).toBe(
      "Create an API key at https://example.com/keys. Set them as DEMO_KEY and DEMO_SECRET. Keep it scoped.",
    );
  });
});

describe("listTokenSteps", () => {
  it("lists every built-in provider's plain tokenSteps in registry order without reading env", () => {
    const entries = listTokenSteps();
    expect(entries).toHaveLength(CLOUD_PROVIDERS.length);
    for (const [index, provider] of CLOUD_PROVIDERS.entries()) {
      expect(entries[index]).toEqual({
        providerId: provider.id,
        displayName: provider.displayName,
        createUrl: provider.credentials.createUrl,
        tokenSteps: (provider as CloudProviderWithTokenSteps).texts.init.tokenSteps,
        envVars: provider.credentials.envVars,
        mode: provider.credentials.mode,
      });
    }
  });

  it("returns defensive copies of envVars so callers cannot mutate registry state", () => {
    const first = listTokenSteps();
    const copy = first[0]?.envVars as string[];
    const original = [...(CLOUD_PROVIDERS[0]?.credentials.envVars ?? [])];
    copy.push("MUTATED_VAR");
    expect(CLOUD_PROVIDERS[0]?.credentials.envVars).toEqual(original);
  });
});

describe.each(CLOUD_PROVIDERS.map((provider) => [provider.id, provider] as const))(
  "%s plain tokenSteps invariants (#426)",
  (id, provider) => {
    const { tokenSteps } = (provider as CloudProviderWithTokenSteps).texts.init;

    it("contains no environment variable name or terminal wording", () => {
      for (const envVar of ALL_PROVIDER_ENV_VARS) {
        expect(tokenSteps, `${id} must not contain ${envVar}`).not.toContain(envVar);
      }
      expect(tokenSteps, `${id} must not match ALL_CAPS_SNAKE`).not.toMatch(ENV_VAR_PATTERN);
      expect(tokenSteps, `${id} must not contain $`).not.toContain("$");
      expect(tokenSteps, `${id} must not contain export`).not.toContain("export ");
      expect(tokenSteps.toLowerCase(), `${id} must not mention environment variable`).not.toContain(
        "environment variable",
      );
    });

    it("is non-empty, includes an https:// link, and names a permission or scope", () => {
      expect(tokenSteps.trim().length, id).toBeGreaterThan(0);
      expect(tokenSteps, id).toContain("https://");
      expect(tokenSteps, id).toMatch(PERMISSION_OR_SCOPE_PATTERN);
    });

    it("does not trigger any secret-detection or redaction pattern (Constitution IV)", () => {
      const redactor = new Redactor();
      expect(redactor.redact(tokenSteps), `${id} triggered Redactor`).toBe(tokenSteps);

      for (const other of CLOUD_PROVIDERS) {
        for (const rule of other.credentials.tokenRules) {
          expect([...tokenSteps.matchAll(rule.pattern)], `${id} matched ${rule.id}`).toHaveLength(
            0,
          );
        }
      }

      for (const declaration of CLOUD_PROVIDER_DECLARATIONS) {
        for (const entry of declaration.credentials.redaction ?? []) {
          expect([...tokenSteps.matchAll(entry.pattern)], `${id} matched ${entry.id}`).toHaveLength(
            0,
          );
        }
      }
    });
  },
);
