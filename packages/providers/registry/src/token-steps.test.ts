import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { DEFAULT_REDACTION_RULES, Redactor } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { CLOUD_PROVIDERS, formatCredentialFix, listTokenSteps } from "./index";

/**
 * Golden `texts.init.fix` strings captured from `main` before adding `tokenSteps` (issue #426).
 * Every built-in provider's terminal credential fix must remain byte-for-byte identical to these.
 */
const GOLDEN_INIT_FIX: Readonly<Record<string, string>> = {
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
    // With NodeBalancers since feature 126.
    "Create a Personal Access Token at https://cloud.linode.com/profile/tokens with Linodes (Read/Write), Firewalls (Read/Write), Images (Read/Write) and Account (Read Only), and with NodeBalancers (Read/Write) for an app with a load balancer, then export LINODE_TOKEN.",
  vultr:
    "Create an API key at https://my.vultr.com/settings/#settingsapi, allow your machine's IP under Access Control (or Allow All IPv4/IPv6 for CI/roaming), and set VULTR_API_KEY to it.",
  scaleway:
    "Create a Scaleway API key with InstancesFullAccess and BlockStorageFullAccess on your project at https://console.scaleway.com/iam/api-keys, then export SCW_ACCESS_KEY, SCW_SECRET_KEY and SCW_DEFAULT_PROJECT_ID.",
  upcloud:
    "In UpCloud's control panel (https://hub.upcloud.com/), open Account → API tokens and create a token, then set UPCLOUD_TOKEN to it. A token acts with the rights of the account that made it and can't be limited to some resources, so make it as a sub-account limited to servers and storage (and, for an app with a load balancer, load balancers and networks), with an expiry of 90 days or less. UpCloud's page for API tokens: https://hub.upcloud.com/account/api-tokens.",
  ionos:
    'In IONOS\'s Data Center Designer, open the Token Manager (https://docs.ionos.com/cloud/set-up-ionos-cloud/management/identity-access-management/token-manager) and generate a token, best as a sub-user whose group has only the "Create Data Center", "Create Snapshot" and "Reserve IP" privileges, then set IONOS_TOKEN to it. A token can\'t be limited: it acts as the user who made it, so make it as a sub-user, and give it at most 90 days. IONOS Cloud sells to businesses only.',
  netcup:
    "Create an offline OIDC refresh token for netcup's Server Control Panel (https://www.servercontrolpanel.de/, client_id=scp, scope=openid offline_access) and set NETCUP_SCP_REFRESH_TOKEN (optionally NETCUP_SCP_USER_ID if your token does not include the numeric SCP userId). SCP tokens reach every server on your netcup account, so keep them only where OpsCrew runs.",
  proxmox:
    "Create OpsCrew's user, role and API token on your node (`pveum user add opscrew@pve`, then `pveum role add OpsCrew -privs \"VM.Allocate VM.Audit VM.Config.CPU VM.Config.Memory VM.Config.Disk VM.Config.Network VM.Config.Cloudinit VM.Config.Options VM.PowerMgmt VM.Snapshot VM.Snapshot.Rollback Pool.Audit VM.GuestAgent.Unrestricted VM.Clone Datastore.AllocateSpace Datastore.Audit SDN.Use SDN.Audit Sys.Audit\"`, then `pveum aclmod /pool/opscrew -user opscrew@pve -role OpsCrew`, then `pveum user token add opscrew@pve opscrew --privsep 0`). Set PROXMOX_VE_ENDPOINT to your node's https:// address (https://<host>:8006) and PROXMOX_VE_API_TOKEN to OpsCrew's token, opscrew@pve!opscrew=<secret> (https://docs.opscrew.dev/proxmox/#api-token).",
  ovhcloudvps:
    "Create an OVHcloud API application and consumer key at https://eu.api.ovh.com/createToken/ with access to GET /me, GET /me/payment/method, POST /order/cart, GET/POST /order/cart/*, GET /me/order/*, POST /me/order/*/pay, POST /me/order/*/payWithRegisteredPaymentMean, GET /me/notification/email/history, GET /me/notification/email/history/*, and GET/POST/PUT/DELETE /vps/* (see https://github.com/ovh/terraform-provider-ovh/blob/master/docs/guides/order_consumer_key_access_rules.md). Then set OVH_ENDPOINT=ovh-eu, OVH_APPLICATION_KEY, OVH_APPLICATION_SECRET and OVH_CONSUMER_KEY.",
};

/**
 * Why each built-in provider keeps an explicit terminal `texts.init.fix` alongside plain
 * `texts.init.tokenSteps` (preserving byte-identical CLI output while separating non-terminal steps).
 */
const LEGACY_FIX_EXCEPTIONS: Readonly<Record<string, string>> = {
  hetzner:
    "Preserves existing single-sentence terminal wording ending in 'and set it as HCLOUD_TOKEN.'.",
  digitalocean:
    "Preserves existing terminal wording ending in 'and set DIGITALOCEAN_TOKEN to it.'.",
  contabo: "Four required env vars interpolated mid-sentence before the whole-account warning.",
  ovhcloud:
    "Four required env vars mapped individually to id, secret, project id and region endpoint.",
  kamatera:
    "Two required env vars (access key + secret key) named mid-paragraph before steps link.",
  linode: "Preserves existing terminal wording ending in 'then export LINODE_TOKEN.'.",
  vultr: "Preserves existing terminal wording ending in 'and set VULTR_API_KEY to it.'.",
  scaleway: "Three required env vars exported together with 'then export SCW_ACCESS_KEY, ...'.",
  upcloud: "Single env var set mid-paragraph before sub-account warning and token page link.",
  ionos: "Single env var set mid-paragraph before sub-user, expiry and business-only warnings.",
  netcup: "Primary refresh-token env var plus optional numeric SCP userId env var mid-paragraph.",
  proxmox: "Shell `pveum` commands plus two env vars with endpoint URL and token format syntax.",
  ovhcloudvps: "Four required env vars including fixed `OVH_ENDPOINT=ovh-eu` assignment.",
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

/** Extracts concrete `https://<host>...` URLs (ignoring bare `https://` protocol prose). */
function extractHttpsUrls(text: string): string[] {
  return [...text.matchAll(/https:\/\/[a-z0-9.-]+[^\s),;]*/gi)].map((match) =>
    match[0].replace(/\.+$/, ""),
  );
}

/** Tests `pattern` against `text` safely whether or not `pattern` carries the `/g` flag. */
function matchesPattern(pattern: RegExp, text: string): boolean {
  return new RegExp(pattern.source, pattern.flags.replace(/g/g, "")).test(text);
}

describe("formatCredentialFix", () => {
  it("produces byte-identical output to main's init.fix for every provider of that time", () => {
    // A provider added since has no earlier text to keep, so its package alone adds it (ADR 0041).
    const before = CLOUD_PROVIDERS.filter(({ id }) => Object.hasOwn(GOLDEN_INIT_FIX, id));
    const ids = before.map(({ id }) => id).sort();
    expect(Object.keys(GOLDEN_INIT_FIX).sort()).toEqual(ids);
    expect(Object.keys(LEGACY_FIX_EXCEPTIONS).sort()).toEqual(ids);
    for (const provider of before) {
      expect(formatCredentialFix(provider), provider.id).toBe(GOLDEN_INIT_FIX[provider.id]);
      expect(formatCredentialFix(provider, { includeScopeNote: true }), provider.id).toBe(
        `${GOLDEN_INIT_FIX[provider.id]}${provider.texts.init.scopeNote}`,
      );
    }
  });

  it("works for external providers that omit tokenSteps", () => {
    const external = {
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
});

describe("listTokenSteps", () => {
  it("lists every built-in provider's plain tokenSteps in registry order without reading env", () => {
    const entries = listTokenSteps();
    expect(entries).toHaveLength(CLOUD_PROVIDERS.length);
    for (const [index, provider] of CLOUD_PROVIDERS.entries()) {
      expect(provider.texts.init.tokenSteps, provider.id).toBeTypeOf("string");
      expect(entries[index]).toEqual({
        providerId: provider.id,
        displayName: provider.displayName,
        createUrl: provider.credentials.createUrl,
        tokenSteps: provider.texts.init.tokenSteps,
        envVars: provider.credentials.envVars,
        mode: provider.credentials.mode,
      });
    }
  });

  it("skips external providers whose tokenSteps is absent or blank", () => {
    const first = CLOUD_PROVIDERS[0];
    expect(first).toBeDefined();
    if (first === undefined) return;
    const { tokenSteps: _omitted, ...initWithoutSteps } = first.texts.init;
    const withoutSteps = {
      ...first,
      id: "external-no-steps",
      texts: { ...first.texts, init: initWithoutSteps },
    };
    const withBlankSteps = {
      ...first,
      id: "external-blank-steps",
      texts: { ...first.texts, init: { ...first.texts.init, tokenSteps: "   " } },
    };
    const entries = listTokenSteps([first, withoutSteps, withBlankSteps]);
    expect(entries.map((entry) => entry.providerId)).toEqual([first.id]);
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
    it("defines a non-empty plain tokenSteps string", () => {
      expect(provider.texts.init.tokenSteps, id).toBeTypeOf("string");
      expect(provider.texts.init.tokenSteps?.trim().length ?? 0, id).toBeGreaterThan(0);
    });

    it("contains no environment variable name or terminal wording", () => {
      const tokenSteps = provider.texts.init.tokenSteps ?? "";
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

    it("includes an https:// link, names a permission or scope, and shares URLs with fix or createUrl", () => {
      const tokenSteps = provider.texts.init.tokenSteps ?? "";
      expect(tokenSteps, id).toContain("https://");
      expect(tokenSteps, id).toMatch(PERMISSION_OR_SCOPE_PATTERN);

      const urls = extractHttpsUrls(tokenSteps);
      expect(urls.length, `${id} must include an https:// URL`).toBeGreaterThan(0);
      for (const url of urls) {
        const known =
          provider.texts.init.fix.includes(url) || provider.credentials.createUrl === url;
        expect(
          known,
          `${id} URL ${url} must appear in texts.init.fix or credentials.createUrl`,
        ).toBe(true);
      }
    });

    it("does not trigger any secret-detection or redaction pattern (Constitution IV)", () => {
      const tokenSteps = provider.texts.init.tokenSteps ?? "";
      const providerRules = [
        ...CLOUD_PROVIDERS.flatMap((other) => other.credentials.tokenRules),
        ...CLOUD_PROVIDER_DECLARATIONS.flatMap(
          (declaration) => declaration.credentials.redaction ?? [],
        ),
      ];
      const redactor = new Redactor({
        rules: [...DEFAULT_REDACTION_RULES, ...providerRules],
      });
      expect(redactor.redact(tokenSteps), `${id} triggered Redactor`).toBe(tokenSteps);

      for (const rule of providerRules) {
        expect(matchesPattern(rule.pattern, tokenSteps), `${id} matched ${rule.id}`).toBe(false);
      }
    });
  },
);
