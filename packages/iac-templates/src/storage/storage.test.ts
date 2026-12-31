// Feature 076: the storage edge's files (T7605).
import { VERIFIER_KEYS_DIR, VERIFIER_SCRIPT } from "@opscrew/server-agent";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { IMAGES } from "../pins";
import {
  renderStorageEdge,
  STORAGE_EDGE_NETWORK,
  STORAGE_EDGE_PROJECT,
  type StorageEdgeInput,
  VERIFIER_MEMORY_MB,
} from "./index";

const BASE = {
  app: "shop",
  hostname: "storage.example.com",
  root: "/srv/storage",
  gid: 997,
  deployUid: 1000,
  deployGid: 1001,
} as const;

const LINKS: StorageEdgeInput = { ...BASE, kind: "sftp-links" };
const S3: StorageEdgeInput = { ...BASE, kind: "s3", garageService: "files" };

type Service = Record<string, unknown> & {
  networks: string[];
  volumes?: unknown[];
  ports?: string[];
};
interface Compose {
  name: string;
  services: Record<string, Service>;
  networks: Record<string, Record<string, unknown>>;
  volumes: Record<string, unknown>;
}

function files(input: StorageEdgeInput): Record<string, string> {
  return Object.fromEntries(renderStorageEdge(input).map((f) => [f.path, f.content]));
}
const compose = (input: StorageEdgeInput): Compose => parse(files(input)["compose.yaml"] ?? "");
const caddyfile = (input: StorageEdgeInput): string => files(input).Caddyfile ?? "";

describe("renderStorageEdge, sftp-links", () => {
  it("renders compose.yaml, the Caddyfile and verifier.mjs (snapshot)", () => {
    const rendered = files(LINKS);
    expect(Object.keys(rendered)).toEqual(["compose.yaml", "Caddyfile", "verifier.mjs"]);
    expect(rendered["verifier.mjs"]).toBe(VERIFIER_SCRIPT);
    expect(rendered["compose.yaml"]).toMatchSnapshot("compose.yaml");
    expect(rendered.Caddyfile).toMatchSnapshot("Caddyfile");
  });

  it("names its Compose project", () => {
    expect(compose(LINKS).name).toBe(STORAGE_EDGE_PROJECT);
  });

  it("runs the pinned Caddy with 64 MB, the web ports, only the binding capability and the storage group", () => {
    const caddy = compose(LINKS).services.caddy;
    expect(caddy).toMatchObject({
      image: IMAGES.caddy.ref,
      restart: "unless-stopped",
      mem_limit: "64m",
      memswap_limit: "64m",
      ports: ["80:80", "443:443", "443:443/udp"],
      cap_drop: ["ALL"],
      cap_add: ["NET_BIND_SERVICE"],
      group_add: ["997"],
      security_opt: ["no-new-privileges:true"],
    });
    expect(caddy?.networks).toEqual(["default", "verify"]);
  });

  it("binds the files folder read-only, never creating it on the host (FR-7613, SC-7603)", () => {
    const volumes = compose(LINKS).services.caddy?.volumes ?? [];
    expect(volumes).toContainEqual({
      type: "bind",
      source: "/srv/storage/shop/files",
      target: "/srv/files",
      read_only: true,
      bind: { create_host_path: false },
    });
    // Every other mount of Caddy is its own file or a named volume: nothing else under the root.
    const others = volumes.filter((v) => typeof v === "string");
    expect(others).toEqual([
      "./Caddyfile:/etc/caddy/Caddyfile:ro",
      "caddy_data:/data",
      "caddy_config:/config",
    ]);
    expect(compose(LINKS).volumes).toEqual({ caddy_data: {}, caddy_config: {} });
  });

  it("follows a root the user named on their own server", () => {
    const volumes = compose({ ...LINKS, root: "/mnt/files" }).services.caddy?.volumes ?? [];
    expect(volumes).toContainEqual(expect.objectContaining({ source: "/mnt/files/shop/files" }));
  });

  it("asks the verifier for each request, then serves the folder with the four headers and no log (FR-7615)", () => {
    expect(caddyfile(LINKS)).toContain(
      [
        "storage.example.com {",
        "\tforward_auth verifier:8080 {",
        "\t\turi /verify",
        "\t\theader_up X-Forwarded-Method {method}",
        "\t\theader_up X-Forwarded-Uri {uri}",
        "\t}",
        "\theader {",
        '\t\tContent-Security-Policy "sandbox"',
        '\t\tX-Content-Type-Options "nosniff"',
        '\t\tReferrer-Policy "no-referrer"',
        '\t\tCache-Control "private"',
        "\t}",
        "\troot * /srv/files",
        "\tfile_server",
        "}",
      ].join("\n"),
    );
    const directives = caddyfile(LINKS)
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"));
    expect(directives.filter((line) => /^\s*log\b/.test(line))).toEqual([]);
    expect(directives.filter((line) => /\bbrowse\b/.test(line))).toEqual([]);
  });

  it("runs the verifier read-only as the deploy user, with no capability, port or way out", () => {
    const { services, networks } = compose(LINKS);
    const verifier = services.verifier;
    expect(verifier).toMatchObject({
      image: IMAGES.nodeAlpine.ref,
      restart: "unless-stopped",
      command: ["node", "/opt/verifier.mjs"],
      user: "1000:1001",
      read_only: true,
      cap_drop: ["ALL"],
      security_opt: ["no-new-privileges:true"],
      mem_limit: `${VERIFIER_MEMORY_MB}m`,
      memswap_limit: `${VERIFIER_MEMORY_MB}m`,
      networks: ["verify"],
    });
    expect(verifier).not.toHaveProperty("ports");
    expect(verifier).not.toHaveProperty("cap_add");
    expect(networks.verify).toEqual({ internal: true });
  });

  it("mounts the keys folder read-only, not the file the rotation replaces (FR-7622)", () => {
    expect(compose(LINKS).services.verifier?.volumes).toEqual([
      "./verifier.mjs:/opt/verifier.mjs:ro",
      `./keys:${VERIFIER_KEYS_DIR}:ro`,
    ]);
  });

  it("checks the verifier's health on /healthz", () => {
    const check = compose(LINKS).services.verifier?.healthcheck as { test: string[] };
    expect(check.test).toEqual([
      "CMD",
      "wget",
      "-q",
      "-O",
      "/dev/null",
      "http://127.0.0.1:8080/healthz",
    ]);
  });

  it("recreates Caddy and the verifier when their files change", () => {
    const labels = (input: StorageEdgeInput, service: string) =>
      compose(input).services[service]?.labels as Record<string, string>;
    const other = { ...LINKS, hostname: "files.example.com" };
    expect(labels(other, "caddy")).not.toEqual(labels(LINKS, "caddy"));
    expect(labels(other, "verifier")).toEqual(labels(LINKS, "verifier"));
    expect(Object.values(labels(LINKS, "verifier"))[0]).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("renderStorageEdge, s3", () => {
  it("renders compose.yaml and the Caddyfile, with no verifier (snapshot)", () => {
    const rendered = files(S3);
    expect(Object.keys(rendered)).toEqual(["compose.yaml", "Caddyfile"]);
    expect(rendered["compose.yaml"]).toMatchSnapshot("compose.yaml");
    expect(rendered.Caddyfile).toMatchSnapshot("Caddyfile");
  });

  it("proxies the hostname to Garage's S3 port with no check and no extra header (FR-7624)", () => {
    const site = caddyfile(S3)
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("#"));
    expect(site).toEqual(["storage.example.com {", "\treverse_proxy files:3900", "}"]);
  });

  it("reaches Garage on the external network opscrew-storage, with no verifier or files folder", () => {
    const { services, networks } = compose(S3);
    expect(STORAGE_EDGE_NETWORK).toBe("opscrew-storage");
    expect(networks).toEqual({
      default: { name: "opscrew-storage-public", external: true },
      [STORAGE_EDGE_NETWORK]: { external: true },
    });
    expect(Object.keys(services)).toEqual(["caddy"]);
    expect(services.caddy?.networks).toEqual(["default", STORAGE_EDGE_NETWORK]);
    expect(services.caddy?.volumes).toEqual([
      "./Caddyfile:/etc/caddy/Caddyfile:ro",
      "caddy_data:/data",
      "caddy_config:/config",
    ]);
    expect(services.caddy).not.toHaveProperty("group_add");
    expect(services.caddy).toMatchObject({
      image: IMAGES.caddy.ref,
      mem_limit: "64m",
      ports: ["80:80", "443:443", "443:443/udp"],
      cap_drop: ["ALL"],
      cap_add: ["NET_BIND_SERVICE"],
    });
  });
});
