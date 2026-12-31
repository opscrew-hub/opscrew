import { describe, expect, it } from "vitest";
import { nginxSiteFiles } from "./__fixtures__/nginx-sites";
import { NGINX_CONF } from "./nginx";
import { RELAY_CONF } from "./openlitespeed-relay";

/** OpsCrew's own variables in `conf` that nothing in it gives a value: nginx refuses to load one. */
function undefinedVariables(conf: string): string[] {
  const code = conf.replace(/^\s*#.*$/gm, "");
  const defined = new Set([
    ...[...code.matchAll(/^\s*(?:map|geo)\s[^{]*?\$(opscrew_\w+)\s*\{/gm)].map((m) => m[1]),
    ...[...code.matchAll(/^\s*set\s+\$(opscrew_\w+)\s/gm)].map((m) => m[1]),
    ...[...code.matchAll(/\(\?<(opscrew_\w+)>/g)].map((m) => m[1]),
  ]);
  const used = new Set([...code.matchAll(/\$\{?(opscrew_\w+)/g)].map((m) => m[1] ?? ""));
  return [...used].filter((name) => !defined.has(name));
}

describe("the variables of an nginx configuration", () => {
  const files = nginxSiteFiles();

  it("are looked at in every kind of site", () => {
    expect(files.length).toBeGreaterThan(150);
    for (const kind of [
      "created, only Cloudflare, pages for addresses: shop.conf",
      "created, only Cloudflare, pages behind Access: shop.conf",
      "own, only Cloudflare, pages for addresses: shop.conf",
      "own, only Cloudflare, pages behind Access: shop.conf",
      "another app's, only Cloudflare, pages for addresses: shop.conf",
      "tunnel, only Cloudflare, pages behind Access: shop.conf",
      "game, only Cloudflare, pages behind Access: bot.conf",
      "game, Cloudflare and everyone, pages for addresses: bot.conf",
      "created, nothing in front, pages for addresses: shop.http.conf",
      "created, Fastly, plain: shop.conf",
      "created, Bunny.net, plain: shop.conf",
      "created, only Cloudflare, canary: shop.conf",
      "own, only Cloudflare, plain: opscrew-gitea.conf",
    ]) {
      expect(files.map(({ name }) => name)).toContain(kind);
    }
  });

  it("are all given a value by the files the server loads", () => {
    const missing = files.flatMap(({ name, content }) =>
      undefinedVariables(`${NGINX_CONF}\n${content}`).map((variable) => `${name}: ${variable}`),
    );
    expect(missing).toEqual([]);
    expect(undefinedVariables(RELAY_CONF)).toEqual([]);
  });

  it("are given it once", () => {
    for (const { name, content } of files) {
      const maps = [...content.matchAll(/^(?:map|geo) [^{]*(\$opscrew_\w+) \{$/gm)].map(
        (m) => m[1],
      );
      expect(new Set(maps).size, name).toBe(maps.length);
    }
  });

  it("would be missed without the map", () => {
    expect(undefinedVariables("\tproxy_set_header X-A $opscrew_edge_address_shop;\n")).toEqual([
      "opscrew_edge_address_shop",
    ]);
  });
});
