/**
 * How each edge proxy refuses a request without the client certificate an edge shows it (#607), as
 * curl on the server says it: a move's check before the switch tells that refusal from a server whose
 * TLS doesn't work, by curl's exit code and the HTTP status.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1`.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateP256, NodeCommandRunner, selfSignedClientCertificate } from "@opscrew/core";
import { afterAll, describe, expect, it } from "vitest";
import { IMAGES } from "../pins";
import { caddySite } from "../runtime/services";
import { NGINX_CONF, NGINX_PORTS, nginxSite } from "./nginx";
import {
  OPENLITESPEED_CATCH_ALL,
  OPENLITESPEED_CHECK,
  OPENLITESPEED_ERROR_PAGE,
  OPENLITESPEED_LOOP,
  OPENLITESPEED_RELOAD,
  openlitespeedConf,
  openlitespeedSite,
} from "./openlitespeed";

const runDocker = process.env.OPSCREW_DOCKER_TESTS === "1";
const runner = new NodeCommandRunner();

const SITE = "shop.example.com";
const lines = (text: readonly string[]) => `${text.join("\n")}\n`;

interface Proxy {
  image: string;
  /** Its HTTPS and HTTP ports in the container. */
  ports: readonly [number, number];
  files: Record<string, string>;
  mounts: readonly (readonly [string, string])[];
  args?: readonly string[];
  run?: readonly string[];
  /** A request without the client certificate, as curl ends: `<status> <exit>`. */
  refusal: string;
}

const PROXIES: Record<string, Proxy> = {
  caddy: {
    image: IMAGES.caddy.ref,
    ports: [443, 80],
    files: {
      Caddyfile: "import /etc/caddy/sites/*.caddy\n",
      "sites/shop.caddy": lines(
        caddySite({
          mode: "direct",
          hosts: [SITE],
          upstream: "shop-backend:80",
          origin: { hostnames: [SITE], dir: "/etc/caddy/tls/shop" },
        }),
      ),
    },
    mounts: [
      ["Caddyfile", "/etc/caddy/Caddyfile"],
      ["sites", "/etc/caddy/sites"],
      ["tls", "/etc/caddy/tls"],
    ],
    refusal: "000 56",
  },
  nginx: {
    image: IMAGES.nginx.ref,
    ports: [NGINX_PORTS.https, NGINX_PORTS.http],
    files: {
      "nginx.conf": NGINX_CONF,
      "sites/shop.conf": lines(
        nginxSite({ app: "shop", mode: "direct", hosts: [SITE], origin: [SITE], maxBodyMb: 20 }),
      ),
    },
    mounts: [
      ["nginx.conf", "/etc/nginx/nginx.conf"],
      ["sites", "/etc/nginx/sites"],
      ["tls", "/etc/nginx/tls"],
    ],
    refusal: "400 0",
  },
  openlitespeed: {
    image: IMAGES.openlitespeed.ref,
    ports: [443, 80],
    files: {
      "httpd_config.conf": openlitespeedConf(true),
      "catchall.conf": OPENLITESPEED_CATCH_ALL,
      "error.html": OPENLITESPEED_ERROR_PAGE,
      "check.sh": OPENLITESPEED_CHECK,
      "reload.sh": OPENLITESPEED_RELOAD,
      "loop.sh": OPENLITESPEED_LOOP,
      ...Object.fromEntries(
        Object.entries(
          openlitespeedSite({ app: "shop", mode: "direct", hosts: [SITE], origin: [SITE] }),
        ).map(([name, text]) => [`sites/${name}`, lines(text)]),
      ),
    },
    mounts: [
      ...["httpd_config.conf", "catchall.conf", "error.html", "check.sh", "reload.sh"].map(
        (file) => [file, `/etc/opscrew/${file}`] as const,
      ),
      ["loop.sh", "/loop.sh"],
      ["sites", "/etc/opscrew/sites"],
      ["tls", "/etc/opscrew/tls"],
    ],
    // It looks up the app's proxy at its start; here that is itself, over HTTP.
    args: ["--init", "--entrypoint", "sh", "--add-host", "shop-kamal-proxy:127.0.0.1"],
    run: ["/loop.sh"],
    refusal: "000 56",
  },
};

describe.skipIf(!runDocker)("a request without the edge's client certificate (#607)", () => {
  const id = `${process.pid}-${Date.now()}`;
  const dirs: string[] = [];
  const containers: string[] = [];

  afterAll(async () => {
    for (const name of containers) await runner.run("docker", ["rm", "-f", "-v", name]);
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  async function docker(args: string[]): Promise<string> {
    const result = await runner.run("docker", args);
    expect(result.exitCode, `${args.join(" ")}\n${result.stderr}`).toBe(0);
    return result.stdout.trim();
  }

  it.each(Object.entries(PROXIES))(
    "%s refuses it in a way of its own, unlike a server whose TLS doesn't work",
    async (key, proxy) => {
      const dir = mkdtempSync(join(tmpdir(), `opscrew-client-certificate-${key}-`));
      dirs.push(dir);
      chmodSync(dir, 0o755);
      for (const folder of ["sites", "tls", "tls/shop"]) mkdirSync(join(dir, folder));
      const made = (commonName: string) => {
        const { privateKey: key } = generateP256();
        const certificate = selfSignedClientCertificate({
          key,
          commonName,
          days: 1,
          keyCertSign: true,
        });
        return { key, certificate };
      };
      const [origin, client] = [made(SITE), made("opscrew-shop")];
      const files: Record<string, string> = {
        ...proxy.files,
        "tls/shop/origin.pem": origin.certificate,
        "tls/shop/origin.key": origin.key,
        "tls/shop/pull.pem": client.certificate,
        "client.pem": client.certificate,
        "client.key": client.key,
      };
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);

      const name = `opscrew-client-certificate-${key}-${id}`;
      containers.push(name);
      const [https, http] = proxy.ports;
      await docker([
        ...["run", "-d", "--name", name],
        ...[https, http].flatMap((port) => ["-p", `127.0.0.1::${port}`]),
        ...proxy.mounts.flatMap(([from, to]) => ["-v", `${join(dir, from)}:${to}:ro`]),
        ...(proxy.args ?? []),
        proxy.image,
        ...(proxy.run ?? []),
      ]);
      const published = async (port: number) =>
        Number(/:(\d+)\s*$/m.exec(await docker(["port", name, `${port}/tcp`]))?.[1]);
      const [secure, plain] = [await published(https), await published(http)];

      /** As a move's check asks on the server: `<status> <exit>`. */
      const ask = async (host: string, port: number, more: string[] = []) => {
        const { stdout, exitCode } = await runner.run("curl", [
          ...["-sS", "-k", "-o", "/dev/null", "--max-time", "10", "-w", "%{http_code}"],
          ...["--resolve", `${host}:${port}:127.0.0.1`, ...more, `https://${host}:${port}/up`],
        ]);
        return `${stdout.trim()} ${exitCode}`;
      };
      const shown = ["--cert", join(dir, "client.pem"), "--key", join(dir, "client.key")];
      // With the certificate the proxy goes on to the app, which isn't there (a 5xx, or the
      // redirect of OpenLiteSpeed's own HTTP site, which stands in for it).
      const deadline = Date.now() + 60_000;
      let through = "";
      while (Date.now() < deadline && !/^[35]0[0-9] 0$/.test(through)) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        through = await ask(SITE, secure, shown);
      }
      expect(through, (await runner.run("docker", ["logs", name])).stderr).toMatch(
        /^[35]0[0-9] 0$/,
      );

      expect(await ask(SITE, secure)).toBe(proxy.refusal);
      // No TLS on the port at all.
      expect(await ask(SITE, plain)).toBe("000 35");
      // No certificate for the name; OpenLiteSpeed answers it with its page for unknown names.
      const unknown = await ask("other.example.com", secure);
      expect(unknown).toBe(key === "openlitespeed" ? "403 0" : "000 35");
    },
    600_000,
  );
});
