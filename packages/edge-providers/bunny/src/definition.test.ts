import { describe, expect, it } from "vitest";
import { definition } from "./definition";
import { BUNNY_EDGE_MODULE_FILES } from "./module";
import { renderBunnyRoot } from "./root";

describe("@opscrew/edge-provider-bunny", () => {
  it("exposes Bunny.net capabilities, shared-header auth, dynamic-ips, and Terraform metadata", () => {
    expect(definition.id).toBe("bunny");
    expect(definition.displayName).toBe("Bunny.net");
    expect(definition.capabilities).toEqual({
      originAuth: "shared-header",
      originAuthHeader: "X-OpsCrew-Origin-Token",
      originIpFiltering: "dynamic-ips",
      realIpHeader: "X-Real-IP",
    });
    expect(definition.credentials.envVars).toEqual(["BUNNYNET_API_KEY"]);
    expect(definition.terraform.provider).toEqual({
      name: "bunnynet",
      source: "BunnyWay/bunnynet",
      version: "~> 0.20.2",
    });
    expect(definition.terraform.dnsRecordResourceType).toBe("bunnynet_dns_record");
    expect(definition.terraform.module?.name).toBe("bunny-edge");
    expect(definition.terraform.root?.resourceIdOutput).toBe("bunny_pullzone_id");
    expect(typeof definition.secops?.checkPlan).toBe("function");
    expect(typeof definition.connector?.verifyCredentials).toBe("function");
  });

  it("renders a safe bunny-edge Terraform module with tls_enabled, IPv6 bracketing, BlockRequest probes, cache off, verified SSL, and no SetRequestHeader secret", () => {
    const main = BUNNY_EDGE_MODULE_FILES["main.tf"] ?? "";
    expect(main).toContain('resource "bunnynet_pullzone" "this"');
    expect(main).toContain("cache_enabled = false");
    expect(main).toContain("verify_ssl          = true");
    expect(main).toContain("forward_host_header = true");
    // On for every name but those whose certificate comes later (#599), of which there are none by default.
    expect(main).toContain("tls_enabled = !contains(var.certificate_later, var.domain)");
    expect(main).toContain("force_ssl   = !contains(var.certificate_later, var.domain)");
    expect(main).toContain('strcontains(var.origin_host, ":")');
    expect(main).toContain('type       = "BlockRequest"');
    for (const pattern of [
      "*/.env*",
      "*/.git/*",
      "*/wp-admin*",
      "*/wp-login.php*",
      "*/xmlrpc.php*",
      "*/phpmyadmin*",
    ]) {
      expect(main).toContain(pattern);
    }
    expect(main).toContain('type        = "PullZone"');
    // Security invariant (ADR 0038 D6): origin verification header NEVER lives in Terraform state.
    expect(main).not.toContain("SetRequestHeader");
    expect(main).not.toContain("X-OpsCrew-Origin-Token");
  });

  // BunnyWay/bunnynet requires `value` on every bunnynet_dns_record; a PullZone record takes the
  // Pull Zone's name there, next to pullzone_id (#411).
  it("gives both PullZone DNS records the value and pullzone_id the provider requires", () => {
    const main = BUNNY_EDGE_MODULE_FILES["main.tf"] ?? "";
    for (const name of ["pullzone", "www_pullzone"]) {
      const block = main.match(
        new RegExp(`resource "bunnynet_dns_record" "${name}" \\{\\n([\\s\\S]*?)\\n\\}\\n`),
      )?.[1];
      expect(block, name).toBeDefined();
      expect(block).toMatch(/^\s+type\s+= "PullZone"$/m);
      expect(block).toMatch(/^\s+value\s+= bunnynet_pullzone\.this\[0\]\.name$/m);
      expect(block).toMatch(/^\s+pullzone_id\s+= bunnynet_pullzone\.this\[0\]\.id$/m);
    }
  });

  it("gives every bunnynet_dns_record a value", () => {
    const main = BUNNY_EDGE_MODULE_FILES["main.tf"] ?? "";
    const blocks = main.split(/^resource "bunnynet_dns_record" /m).slice(1);
    expect(blocks).toHaveLength(8);
    for (const block of blocks) {
      expect(block.slice(0, block.indexOf("\n}\n"))).toMatch(/^\s+value\s+= /m);
    }
  });

  it("falls back to ipv6Expr for origin_host via coalesce() so IPv6-only servers work", () => {
    const root = renderBunnyRoot({
      appName: "shop",
      domain: "shop.example.com",
      zone: "example.com",
      www: false,
      proxied: true,
      manageDns: true,
      dnsZoneId: 12345,
      wafCustomRules: true,
      ipv4Expr: "module.server.ipv4_address",
      ipv6Expr: "module.server.ipv6_address",
      hasDomainVar: false,
    });
    expect(root.mainLines.join("\n")).toContain(
      "origin_host      = coalesce(module.server.ipv4_address, module.server.ipv6_address)",
    );
  });

  // #629: the probes only at the start of the path.
  describe("the probe rule of an app that checks only the start of the path", () => {
    const input = {
      appName: "cloud",
      domain: "cloud.example.com",
      zone: "example.com",
      www: false,
      proxied: true,
      manageDns: true,
      dnsZoneId: 12345,
      wafCustomRules: true,
      ipv4Expr: "module.server.ipv4_address",
      ipv6Expr: "module.server.ipv6_address",
      hasDomainVar: false,
    } as const;
    const main = BUNNY_EDGE_MODULE_FILES["main.tf"] ?? "";
    /** The `pattern:` values of the list `name`, as JavaScript regular expressions. */
    const patterns = (name: string) =>
      [
        ...(new RegExp(`${name} = \\[([\\s\\S]*?)\\n {2}\\]`).exec(main)?.[1] ?? "").matchAll(
          /"((?:[^"\\]|\\.)*)"/g,
        ),
      ]
        .map((m) => (JSON.parse(`"${m[1]}"`) as string).replace(/^pattern:/, ""))
        // Lua: % escapes; a backslash and / in a class are themselves.
        .map(
          (lua) =>
            new RegExp(
              lua
                .replaceAll("\\", "\\\\")
                .replace(/%(.)/g, (_, c) => (/\w/.test(c) ? c : `\\${c}`)),
            ),
        );
    const blocked = (path: string) => {
      const url = `https://cloud.example.com${path}`;
      const today = ["/.env", "/.git/", "/wp-admin", "/wp-login.php", "/xmlrpc.php", "/phpmyadmin"];
      return (
        patterns("root_probes").some((p) => p.test(url)) ||
        (patterns("odd_paths").some((p) => p.test(url)) && today.some((p) => url.includes(p)))
      );
    };

    it("blocks the six at the start of the path, in either case, and not below it", () => {
      expect(patterns("root_probes")).toHaveLength(6);
      for (const path of [
        "/.env",
        "/.git/config",
        "/wp-admin",
        "/WP-Login.php",
        "/xmlrpc.php",
        "/phpMyAdmin/",
      ]) {
        expect(blocked(path), path).toBe(true);
      }
      for (const path of [
        "/",
        "/remote.php/dav/files/ana/.env",
        "/ana/phpmyadmin/compare/v1...v2",
        "/a/xmlrpc.php",
      ]) {
        expect(blocked(path), path).toBe(false);
      }
    });

    it("still blocks them where a server may read the path as one at the root", () => {
      for (const start of [
        "/",
        "/.",
        "/%2e",
        "/%2F",
        "/%5c",
        "/\\",
        "/;a",
        "/a/..",
        "/a/%2E%2E",
        "/a/..;",
        "/a/..%2f",
        "/a//..",
        "/a/%2f/..",
        "/%252e",
        "/a/%252E%252e",
        "/%252f",
        "/a/..%3b",
        "/%3Ba",
      ]) {
        expect(blocked(`${start}/.env`), start).toBe(true);
      }
    });

    it("is off by default in the module, and asked for by the root only with the setting", () => {
      expect(BUNNY_EDGE_MODULE_FILES["variables.tf"]).toMatch(
        /variable "probe_root" \{[^}]*type\s+= bool[^}]*default\s+= false/,
      );
      const before = renderBunnyRoot(input);
      const root = renderBunnyRoot({ ...input, probeRule: "root" });
      const line = root.mainLines.find((l) => l.includes("probe_root"));
      expect(line?.replace(/\s+/g, " ")).toBe(" probe_root = var.bunny_probe_root");
      expect(root.variables.find((v) => v.name === "bunny_probe_root")?.type).toBe("bool");
      expect(root.tfvars.bunny_probe_root).toBe(true);
      expect(root.mainLines.filter((l) => l !== line)).toEqual(before.mainLines);
      expect(JSON.stringify(before)).not.toContain("probe_root");
    });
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
      dnsZoneId: 12345,
      wafCustomRules: true,
      ipv4Expr: "module.server.ipv4_address",
      ipv6Expr: "module.server.ipv6_address",
      hasDomainVar: false,
    } as const;

    it("leaves /wp-admin and /wp-login.php open in the module, and still blocks the rest", () => {
      const main = BUNNY_EDGE_MODULE_FILES["main.tf"] ?? "";
      const [, wordpress, others] =
        /var\.wordpress \? concat\(([\s\S]*?)\n\s+\) : \[([^\]]*)\]/.exec(main) ?? [];
      const patterns = (list: string | undefined) =>
        [...(list ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
      expect(patterns(wordpress)).toEqual([
        "*/.env*",
        "*/.git/*",
        "*/xmlrpc.php*",
        "*/phpmyadmin*",
      ]);
      // Every other app's rule, as it was.
      expect(patterns(others)).toEqual([
        "*/.env*",
        "*/.git/*",
        "*/wp-admin*",
        "*/wp-login.php*",
        "*/xmlrpc.php*",
        "*/phpmyadmin*",
      ]);
      expect(BUNNY_EDGE_MODULE_FILES["variables.tf"]).toMatch(
        /variable "wordpress" \{[^}]*type\s+= bool[^}]*default\s+= false/,
      );
    });

    // T8315: Jetpack and the WordPress mobile apps call /xmlrpc.php.
    it("leaves xmlrpc.php open too with wordpress_xmlrpc, off by default, and nothing else", () => {
      const main = BUNNY_EDGE_MODULE_FILES["main.tf"] ?? "";
      const [, wordpress] = /var\.wordpress \? concat\(([\s\S]*?)\n\s+\) : \[/.exec(main) ?? [];
      expect((wordpress ?? "").split("\n").map((line) => line.trim())).toEqual([
        "",
        '["*/.env*", "*/.git/*"],',
        'var.wordpress_xmlrpc ? [] : ["*/xmlrpc.php*"],',
        '["*/phpmyadmin*"],',
      ]);
      expect(BUNNY_EDGE_MODULE_FILES["variables.tf"]).toMatch(
        /variable "wordpress_xmlrpc" \{[^}]*type\s+= bool[^}]*default\s+= false/,
      );
    });

    it("is asked for by the root only for a WordPress site", () => {
      const site = renderBunnyRoot({ ...input, wordpress: true });
      expect(site.mainLines).toContain("  wordpress        = var.bunny_wordpress");
      expect(site.variables.map((v) => v.name)).toContain("bunny_wordpress");
      expect(site.tfvars.bunny_wordpress).toBe(true);
    });

    // T8315: `security.wordpressXmlrpc`, through the contract's `wordpressXmlrpc`.
    it("is asked to leave xmlrpc.php open only for a WordPress site with the setting", () => {
      const site = renderBunnyRoot({ ...input, wordpress: true });
      const open = renderBunnyRoot({ ...input, wordpress: true, wordpressXmlrpc: true });
      const line = open.mainLines.find((l) => l.includes("wordpress_xmlrpc"));
      expect(line?.replace(/\s+/g, " ")).toBe(" wordpress_xmlrpc = var.bunny_wordpress_xmlrpc");
      expect(open.variables.find((v) => v.name === "bunny_wordpress_xmlrpc")?.type).toBe("bool");
      expect(open.tfvars.bunny_wordpress_xmlrpc).toBe(true);
      // Nothing else changes: the same root with that one line, variable and value more.
      expect(open.mainLines.filter((l) => l !== line)).toEqual(site.mainLines);
      expect(open.variables.filter((v) => v.name !== "bunny_wordpress_xmlrpc")).toEqual(
        site.variables,
      );
      const { bunny_wordpress_xmlrpc: _, ...rest } = open.tfvars;
      expect(rest).toEqual(site.tfvars);
      expect(open.outputLines).toEqual(site.outputLines);

      // Off or absent, and for any other app with it: the root as it was.
      expect(renderBunnyRoot({ ...input, wordpress: true, wordpressXmlrpc: false })).toEqual(site);
      const other = renderBunnyRoot(input);
      expect(renderBunnyRoot({ ...input, wordpressXmlrpc: true })).toEqual(other);
      expect(renderBunnyRoot({ ...input, wordpress: false, wordpressXmlrpc: true })).toEqual(other);
    });

    it("leaves every other app's root as it was", () => {
      const before = renderBunnyRoot(input);
      expect(renderBunnyRoot({ ...input, wordpress: false })).toEqual(before);
      expect(JSON.stringify(before)).not.toContain("wordpress");
    });
  });
});
