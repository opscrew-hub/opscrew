import { describe, expect, it } from "vitest";
import { definition } from "./definition";
import { FASTLY_EDGE_MODULE_FILES } from "./module";
import { renderFastlyRoot } from "./root";

describe("@opscrew/edge-provider-fastly", () => {
  it("exposes Fastly edge-only capabilities, mTLS client cert auth, compact-cidrs, Fastly-Client-IP, and Terraform metadata", () => {
    expect(definition.id).toBe("fastly");
    expect(definition.displayName).toBe("Fastly");
    expect(definition.capabilities).toEqual({
      originAuth: "mtls-client-cert",
      originIpFiltering: "compact-cidrs",
      realIpHeader: "Fastly-Client-IP",
    });
    expect(definition.credentials.envVars).toEqual(["FASTLY_API_KEY"]);
    expect(definition.terraform.provider).toEqual({
      name: "fastly",
      source: "fastly/fastly",
      version: "~> 10.4",
    });
    expect(definition.terraform.dnsRecordResourceType).toBeUndefined();
    expect(definition.terraform.module?.name).toBe("fastly-edge");
    expect(definition.terraform.root?.resourceIdOutput).toBe("fastly_service_id");
    expect(definition.terraform.root?.backendNameOutput).toBe("fastly_backend_name");
    expect(definition.terraform.root?.edgeDnsOutputs).toEqual({
      cnameTarget: "edge_cname_target",
      ipv4Targets: "edge_ipv4_targets",
      ipv6Targets: "edge_ipv6_targets",
      tlsValidationRecords: "tls_validation_records",
    });
    expect(typeof definition.secops?.checkPlan).toBe("function");
    expect(typeof definition.connector?.verifyCredentials).toBe("function");
    expect(typeof definition.connector?.getIpRanges).toBe("function");
  });

  it("renders a safe fastly-edge Terraform module with dynamic pass, free VCL 403 probe blocking, managed TLS, and no ssl_client_key", () => {
    const main = FASTLY_EDGE_MODULE_FILES["main.tf"] ?? "";
    const outputs = FASTLY_EDGE_MODULE_FILES["outputs.tf"] ?? "";
    expect(main).toContain('resource "fastly_service_vcl" "this"');
    expect(main).toContain('action    = "pass"');
    expect(main).toContain("force_ssl = true");
    expect(main).toContain("use_ssl           = true");
    expect(main).toContain("ssl_check_cert    = true");
    expect(main).toContain('dynamic "condition"');
    expect(main).toContain('dynamic "response_object"');
    expect(main).toContain("status            = 403");
    for (const part of ["\\.env", "\\.git/", "wp-admin", "wp-login", "xmlrpc", "phpmyadmin"]) {
      expect(main).toContain(part);
    }
    expect(main).toContain('data "fastly_tls_configuration" "default"');
    expect(main).toContain('resource "fastly_tls_subscription" "this"');
    expect(main).toContain("configuration_id      = data.fastly_tls_configuration.default.id");
    expect(main).toContain("ignore_changes = [backend]");
    expect(outputs).toContain('output "edge_cname_target"');
    expect(outputs).toContain("try([for r in data.fastly_tls_configuration.default.dns_records");
    expect(outputs).not.toContain(
      "one([for r in data.fastly_tls_configuration.default.dns_records",
    );
    expect(outputs).toContain('output "edge_ipv4_targets"');
    expect(outputs).toContain('output "edge_ipv6_targets"');
    expect(outputs).toContain('output "tls_validation_records"');
    expect(outputs).toContain("for host in local.tls_hosts :");
    expect(outputs).toContain("fastly_tls_subscription.this.managed_dns_challenges");
    // Security invariant (ADR 0038 D6): mTLS private key NEVER enters Terraform state.
    expect(main).not.toContain("ssl_client_key");
  });

  it("always writes the visitor's address in Fastly-Client-IP, whatever the request has", () => {
    const main = FASTLY_EDGE_MODULE_FILES["main.tf"] ?? "";
    const header = /\n {2}header \{\n([^}]*)\n {2}\}\n/.exec(main)?.[1];
    expect(header?.split("\n").map((line) => line.trim().replace(/ +/g, " "))).toEqual([
      'name = "OpsCrew visitor address"',
      'type = "request"',
      'action = "set"',
      'destination = "http.Fastly-Client-IP"',
      'source = "client.ip"',
      "ignore_if_set = false",
    ]);
    // `client.ip` is the visitor only on the first Fastly server.
    expect(main).not.toContain("shield ");
  });

  it("falls back to ipv6Expr for origin_host, emits fastly_tls_subscription_validation, and uses moduleName consistently", () => {
    const root = renderFastlyRoot({
      moduleName: "dns",
      appName: "shop",
      domain: "shop.example.com",
      zone: "example.com",
      www: false,
      proxied: true,
      manageDns: false,
      wafCustomRules: true,
      ipv4Expr: "module.server.ipv4_address",
      ipv6Expr: "module.server.ipv6_address",
      hasDomainVar: false,
      dependsOnDnsModule: true,
    });
    const main = root.mainLines.join("\n");
    const outputs = root.outputLines.join("\n");
    expect(main).toContain(
      "origin_host      = coalesce(module.server.ipv4_address, module.server.ipv6_address)",
    );
    expect(main).toContain('module "dns" {');
    expect(main).toContain('resource "fastly_tls_subscription_validation" "dns" {');
    expect(main).toContain("subscription_id = module.dns.tls_subscription_id");
    expect(main).toContain("depends_on      = [module.dns]");
    expect(outputs).toContain("value = module.dns.service_id");
    expect(outputs).toContain("value = module.dns.backend_name");
    expect(outputs).toContain("value = module.dns.tls_subscription_id");
    expect(outputs).not.toContain("module.edge.");
  });

  // T8313: a WordPress site signs in at /wp-login.php and is run from /wp-admin.
  describe("the probe rule of a WordPress site", () => {
    const input = {
      appName: "shop",
      domain: "shop.example.com",
      zone: "example.com",
      www: false,
      proxied: true,
      manageDns: false,
      wafCustomRules: true,
      ipv4Expr: "module.server.ipv4_address",
      ipv6Expr: "module.server.ipv6_address",
      hasDomainVar: false,
    } as const;

    it("leaves /wp-admin and /wp-login.php open in the module, and still blocks the rest", () => {
      const main = FASTLY_EDGE_MODULE_FILES["main.tf"] ?? "";
      const [, wordpress, others] =
        /statement = var\.wordpress && var\.wordpress_xmlrpc \? "[^\n]*" : var\.wordpress \? "([^\n]*)" : "([^\n]*)"\n/.exec(
          main,
        ) ?? [];
      expect(wordpress).toBe(
        String.raw`req.url.path ~ \"^/(\\.env|\\.git/|(.*/)?xmlrpc\\.php|phpmyadmin)\"`,
      );
      // Every other app's rule, as it was.
      expect(others).toBe(
        String.raw`req.url.path ~ \"^/(\\.env|\\.git/|wp-admin|wp-login\\.php|xmlrpc\\.php|phpmyadmin)\"`,
      );
      expect(FASTLY_EDGE_MODULE_FILES["variables.tf"]).toMatch(
        /variable "wordpress" \{[^}]*type\s+= bool[^}]*default\s+= false/,
      );
    });

    it("blocks xmlrpc.php at any depth for a WordPress site (Bedrock's /wp/xmlrpc.php), and leaves its sign-in open there too", () => {
      const main = FASTLY_EDGE_MODULE_FILES["main.tf"] ?? "";
      const [, wordpress] =
        /statement = var\.wordpress && var\.wordpress_xmlrpc \? "[^\n]*" : var\.wordpress \? "([^\n]*)" : "([^\n]*)"\n/.exec(
          main,
        ) ?? [];
      // The HCL string's escapes undone: the pattern as the edge gets it.
      const pattern = new RegExp(
        (wordpress ?? "").replace(/\\(["\\])/g, "$1").replace(/^req\.url\.path ~ "(.*)"$/, "$1"),
      );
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
      const main = FASTLY_EDGE_MODULE_FILES["main.tf"] ?? "";
      const [, open] =
        /statement = var\.wordpress && var\.wordpress_xmlrpc \? "([^\n]*)" : var\.wordpress \? "/.exec(
          main,
        ) ?? [];
      expect(open).toBe(String.raw`req.url.path ~ \"^/(\\.env|\\.git/|phpmyadmin)\"`);
      // The HCL string's escapes undone: the pattern as the edge gets it.
      const pattern = new RegExp(
        (open ?? "").replace(/\\(["\\])/g, "$1").replace(/^req\.url\.path ~ "(.*)"$/, "$1"),
      );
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
      expect(FASTLY_EDGE_MODULE_FILES["variables.tf"]).toMatch(
        /variable "wordpress_xmlrpc" \{[^}]*type\s+= bool[^}]*default\s+= false/,
      );
    });

    it("is asked for by the root only for a WordPress site", () => {
      const site = renderFastlyRoot({ ...input, wordpress: true });
      expect(site.mainLines).toContain("  wordpress        = var.fastly_wordpress");
      expect(site.variables.map((v) => v.name)).toContain("fastly_wordpress");
      expect(site.tfvars.fastly_wordpress).toBe(true);
    });

    // T8315: `security.wordpressXmlrpc`, through the contract's `wordpressXmlrpc`.
    it("is asked to leave xmlrpc.php open only for a WordPress site with the setting", () => {
      const site = renderFastlyRoot({ ...input, wordpress: true });
      const open = renderFastlyRoot({ ...input, wordpress: true, wordpressXmlrpc: true });
      const line = open.mainLines.find((l) => l.includes("wordpress_xmlrpc"));
      expect(line?.replace(/\s+/g, " ")).toBe(" wordpress_xmlrpc = var.fastly_wordpress_xmlrpc");
      expect(open.variables.find((v) => v.name === "fastly_wordpress_xmlrpc")?.type).toBe("bool");
      expect(open.tfvars.fastly_wordpress_xmlrpc).toBe(true);
      // Nothing else changes: the same root with that one line, variable and value more.
      expect(open.mainLines.filter((l) => l !== line)).toEqual(site.mainLines);
      expect(open.variables.filter((v) => v.name !== "fastly_wordpress_xmlrpc")).toEqual(
        site.variables,
      );
      const { fastly_wordpress_xmlrpc: _, ...rest } = open.tfvars;
      expect(rest).toEqual(site.tfvars);
      expect(open.outputLines).toEqual(site.outputLines);

      // Off or absent, and for any other app with it: the root as it was.
      expect(renderFastlyRoot({ ...input, wordpress: true, wordpressXmlrpc: false })).toEqual(site);
      const other = renderFastlyRoot(input);
      expect(renderFastlyRoot({ ...input, wordpressXmlrpc: true })).toEqual(other);
      expect(renderFastlyRoot({ ...input, wordpress: false, wordpressXmlrpc: true })).toEqual(
        other,
      );
    });

    it("leaves every other app's root as it was", () => {
      const before = renderFastlyRoot(input);
      expect(renderFastlyRoot({ ...input, wordpress: false })).toEqual(before);
      expect(JSON.stringify(before)).not.toContain("wordpress");
    });
  });
});
