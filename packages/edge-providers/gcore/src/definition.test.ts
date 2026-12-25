import { describe, expect, it } from "vitest";
import { definition } from "./definition";
import { GCORE_EDGE_MODULE_FILES } from "./module";
import { renderGcoreRoot } from "./root";

describe("@opscrew/edge-provider-gcore", () => {
  it("takes both forms of token that Gcore's own pages show for the certificate's renewal", () => {
    const token = "a1B2_c3.d4-".repeat(4);
    const pattern = definition.acmeDns01?.tokenPattern;
    for (const separator of ["_", "$"]) {
      expect(pattern?.test(["7711", token].join(separator)), separator).toBe(true);
    }
    expect(pattern?.test(["7711", token, token].join("$"))).toBe(true);
    for (const form of [token, `7711 ${token}`, `7711_${token}\n`, `x7711_${token}`]) {
      expect(pattern?.test(form), form).toBe(false);
    }
  });

  it("exposes Gcore capabilities, shared-header auth, dynamic-ips, X-Forwarded-For, and Terraform metadata", () => {
    expect(definition.id).toBe("gcore");
    expect(definition.displayName).toBe("Gcore");
    expect(definition.capabilities).toEqual({
      originAuth: "shared-header",
      originAuthHeader: "X-OpsCrew-Origin-Token",
      originIpFiltering: "dynamic-ips",
      realIpHeader: "X-Forwarded-For",
      originCertificate: "any",
    });
    expect(definition.credentials.envVars).toEqual(["GCORE_PERMANENT_API_TOKEN"]);
    expect(definition.terraform.provider).toEqual({
      name: "gcore",
      source: "G-Core/gcore",
      version: "~> 0.37.2",
    });
    expect(definition.terraform.dnsRecordResourceType).toBe("gcore_dns_zone_record");
    expect(definition.terraform.module?.name).toBe("gcore-edge");
    expect(definition.terraform.root?.resourceIdOutput).toBe("gcore_cdn_resource_id");
    expect(typeof definition.secops?.checkPlan).toBe("function");
    expect(typeof definition.connector?.verifyCredentials).toBe("function");
    expect(typeof definition.connector?.lookupDnsZone).toBe("function");
  });

  it("renders a safe gcore-edge Terraform module with automated LE SSL, gcore_cdn_client CNAME target, force_return 403 probes, cache off, HTTPS origin, and no static_request_headers", () => {
    const main = GCORE_EDGE_MODULE_FILES["main.tf"] ?? "";
    expect(main).toContain('data "gcore_cdn_client" "this"');
    expect(main).toContain('resource "gcore_cdn_origingroup" "this"');
    expect(main).toContain('resource "gcore_cdn_sslcert" "this"');
    expect(main).toContain("automated = true");
    expect(main).toContain('resource "gcore_cdn_resource" "this"');
    expect(main).toContain('origin_protocol     = "HTTPS"');
    expect(main).toContain("ssl_enabled         = true");
    expect(main).toContain("ssl_data            = gcore_cdn_sslcert.this[0].id");
    expect(main).toContain("edge_cache_settings {\n      enabled = false");
    expect(main).toContain("ignore_query_string {\n      enabled = true\n      value   = false");
    expect(main).toContain("redirect_http_to_https {\n      enabled = true\n      value   = true");
    expect(main).toContain('resource "gcore_cdn_rule" "block_probes"');
    expect(main).toContain("force_return {");
    expect(main).toContain("code    = 403");
    expect(main).toContain(`content = "\${data.gcore_cdn_client.this[0].cname}."`);
    expect(main).not.toContain(`content = "\${gcore_cdn_resource.this[0].cname}."`);
    for (const part of ["\\.env", "\\.git/", "wp-admin", "wp-login", "xmlrpc", "phpmyadmin"]) {
      expect(main).toContain(part);
    }
    // Security invariant (ADR 0038 D6): origin verification header NEVER lives in Terraform state,
    // and lifecycle.ignore_changes prevents later applies from wiping the API-managed header.
    expect(main).toContain("ignore_changes = [options[0].static_request_headers]");
    expect(main).not.toMatch(/static_request_headers\s*\{/);
    expect(main).not.toContain("X-OpsCrew-Origin-Token");
  });

  it("falls back to ipv6Expr for origin_host via coalesce() so IPv6-only servers work", () => {
    const root = renderGcoreRoot({
      appName: "shop",
      domain: "shop.example.com",
      zone: "example.com",
      www: false,
      proxied: true,
      manageDns: true,
      wafCustomRules: true,
      ipv4Expr: "module.server.ipv4_address",
      ipv6Expr: "module.server.ipv6_address",
      hasDomainVar: false,
    });
    expect(root.mainLines.join("\n")).toContain(
      "origin_host       = coalesce(module.server.ipv4_address, module.server.ipv6_address)",
    );
  });

  // T8313: a WordPress site signs in at /wp-login.php and is run from /wp-admin.
  describe("the probe rule of a WordPress site", () => {
    const input = {
      appName: "shop",
      domain: "shop.example.com",
      zone: "example.com",
      www: false,
      proxied: true,
      manageDns: true,
      wafCustomRules: true,
      ipv4Expr: "module.server.ipv4_address",
      ipv6Expr: "module.server.ipv6_address",
      hasDomainVar: false,
    } as const;

    it("leaves /wp-admin and /wp-login.php open in the module, and still blocks the rest", () => {
      const main = GCORE_EDGE_MODULE_FILES["main.tf"] ?? "";
      const [, wordpress, others] =
        /rule\s+= var\.wordpress && var\.wordpress_xmlrpc \? "[^\n]*" : var\.wordpress \? "([^\n]*)" : "([^\n]*)"\n/.exec(
          main,
        ) ?? [];
      expect(wordpress).toBe(String.raw`^/(\\.env|\\.git/|(.*/)?xmlrpc\\.php|phpmyadmin)`);
      // Every other app's rule, as it was.
      expect(others).toBe(
        String.raw`^/(\\.env|\\.git/|wp-admin|wp-login\\.php|xmlrpc\\.php|phpmyadmin)`,
      );
      expect(GCORE_EDGE_MODULE_FILES["variables.tf"]).toMatch(
        /variable "wordpress" \{[^}]*type\s+= bool[^}]*default\s+= false/,
      );
    });

    it("blocks xmlrpc.php at any depth for a WordPress site (Bedrock's /wp/xmlrpc.php), and leaves its sign-in open there too", () => {
      const main = GCORE_EDGE_MODULE_FILES["main.tf"] ?? "";
      const [, wordpress] =
        /rule\s+= var\.wordpress && var\.wordpress_xmlrpc \? "[^\n]*" : var\.wordpress \? "([^\n]*)" : "([^\n]*)"\n/.exec(
          main,
        ) ?? [];
      // The HCL string's escapes undone: the pattern as the edge gets it.
      const pattern = new RegExp((wordpress ?? "").replace(/\\(["\\])/g, "$1"));
      // Gcore asks for a pattern that starts with "^/"; Fastly's keeps the same shape.
      expect(pattern.source.startsWith("^\\/")).toBe(true);
      for (const blocked of [
        "/xmlrpc.php",
        "/wp/xmlrpc.php",
        "/.env",
        "/.env.production",
        "/.git/config",
        "/phpmyadmin/index.php",
      ]) {
        expect(pattern.test(blocked), blocked).toBe(true);
      }
      for (const open of [
        "/",
        "/wp-login.php",
        "/wp/wp-login.php",
        "/wp-admin/",
        "/wp/wp-admin/admin-ajax.php",
        "/notxmlrpc.php",
        "/blog/notxmlrpc.php",
      ]) {
        expect(pattern.test(open), open).toBe(false);
      }
    });

    // T8315: Jetpack and the WordPress mobile apps call /xmlrpc.php.
    it("leaves xmlrpc.php open too with wordpress_xmlrpc, off by default, and nothing else", () => {
      const main = GCORE_EDGE_MODULE_FILES["main.tf"] ?? "";
      const [, open] =
        /rule\s+= var\.wordpress && var\.wordpress_xmlrpc \? "([^\n]*)" : var\.wordpress \? "/.exec(
          main,
        ) ?? [];
      expect(open).toBe(String.raw`^/(\\.env|\\.git/|phpmyadmin)`);
      // The HCL string's escapes undone: the pattern as the edge gets it.
      const pattern = new RegExp((open ?? "").replace(/\\(["\\])/g, "$1"));
      expect(pattern.source.startsWith("^\\/")).toBe(true);
      for (const blocked of [
        "/.env",
        "/.env.production",
        "/.git/config",
        "/phpmyadmin/index.php",
      ]) {
        expect(pattern.test(blocked), blocked).toBe(true);
      }
      for (const path of [
        "/",
        "/xmlrpc.php",
        "/wp/xmlrpc.php",
        "/wp-login.php",
        "/wp-admin/admin-ajax.php",
      ]) {
        expect(pattern.test(path), path).toBe(false);
      }
      expect(GCORE_EDGE_MODULE_FILES["variables.tf"]).toMatch(
        /variable "wordpress_xmlrpc" \{[^}]*type\s+= bool[^}]*default\s+= false/,
      );
    });

    it("is asked for by the root only for a WordPress site", () => {
      const site = renderGcoreRoot({ ...input, wordpress: true });
      expect(site.mainLines).toContain("  wordpress         = var.gcore_wordpress");
      expect(site.variables.map((v) => v.name)).toContain("gcore_wordpress");
      expect(site.tfvars.gcore_wordpress).toBe(true);
    });

    // T8315: `security.wordpressXmlrpc`, through the contract's `wordpressXmlrpc`.
    it("is asked to leave xmlrpc.php open only for a WordPress site with the setting", () => {
      const site = renderGcoreRoot({ ...input, wordpress: true });
      const open = renderGcoreRoot({ ...input, wordpress: true, wordpressXmlrpc: true });
      const line = open.mainLines.find((l) => l.includes("wordpress_xmlrpc"));
      expect(line?.replace(/\s+/g, " ")).toBe(" wordpress_xmlrpc = var.gcore_wordpress_xmlrpc");
      expect(open.variables.find((v) => v.name === "gcore_wordpress_xmlrpc")?.type).toBe("bool");
      expect(open.tfvars.gcore_wordpress_xmlrpc).toBe(true);
      // Nothing else changes: the same root with that one line, variable and value more.
      expect(open.mainLines.filter((l) => l !== line)).toEqual(site.mainLines);
      expect(open.variables.filter((v) => v.name !== "gcore_wordpress_xmlrpc")).toEqual(
        site.variables,
      );
      const { gcore_wordpress_xmlrpc: _, ...rest } = open.tfvars;
      expect(rest).toEqual(site.tfvars);
      expect(open.outputLines).toEqual(site.outputLines);

      // Off or absent, and for any other app with it: the root as it was.
      expect(renderGcoreRoot({ ...input, wordpress: true, wordpressXmlrpc: false })).toEqual(site);
      const other = renderGcoreRoot(input);
      expect(renderGcoreRoot({ ...input, wordpressXmlrpc: true })).toEqual(other);
      expect(renderGcoreRoot({ ...input, wordpress: false, wordpressXmlrpc: true })).toEqual(other);
    });

    it("leaves every other app's root as it was", () => {
      const before = renderGcoreRoot(input);
      expect(renderGcoreRoot({ ...input, wordpress: false })).toEqual(before);
      expect(JSON.stringify(before)).not.toContain("wordpress");
    });
  });
});
