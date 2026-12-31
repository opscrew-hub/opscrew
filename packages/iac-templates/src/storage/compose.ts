import { STORAGE_PUBLIC_NETWORK } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { VERIFIER_KEYS_DIR, VERIFIER_SCRIPT } from "@opscrew/server-agent";
import { composeFile } from "../addons/compose";
import { IMAGES } from "../pins";
import { memoryLimit } from "../runtime/components";
import { hardened } from "../runtime/services";
import { FILES_IN_CADDY, VERIFIER_PORT, VERIFIER_SERVICE } from "./caddyfile";

/**
 * What the storage edge is rendered from, all of it in the host plan (so in its hash):
 * - `kind`: `sftp-links` (Caddy serves the files folder behind the verifier) or `s3` (Caddy proxies
 *   to Garage, `garageService` its service name on the storage server);
 * - `app`, and `hostname`, the storage server's site;
 * - `root`: the storage folder (`/srv/storage`, or the folder the user named on their own server);
 *   the files are in `<root>/<app>/files`;
 * - `gid`: the `opscrew-storage` group's, whose files Caddy reads;
 * - `deployUid`, `deployGid`: the deploy user's, whom the verifier runs as, owner of the keys file.
 *
 * `root`, `gid` and the deploy user's ids are used by `sftp-links` only.
 */
export type StorageEdgeInput = {
  app: string;
  hostname: string;
  root: string;
  gid: number;
  deployUid: number;
  deployGid: number;
} & ({ kind: "sftp-links" } | { kind: "s3"; garageService: string });

/** The storage edge's Compose project (`/srv/storage-edge` on the storage server). */
export const STORAGE_EDGE_PROJECT = "opscrew-storage";

/**
 * The external Docker network of kind `s3` on which Caddy reaches Garage: the `storage` host step
 * creates it, and Garage's service on the storage server joins it.
 */
export const STORAGE_EDGE_NETWORK = "opscrew-storage";

/**
 * The verifier's memory limit, in MB: at least twice its peak in the Docker test, rounded up to
 * 16 MB (`storage.docker.test.ts`). In two runs `docker stats` read 19.8 and 23.7 MiB idle, and
 * peaks of 21.9 and 26.6 MiB through 10,000 links, half of them valid (2026-12-10,
 * node:24-alpine).
 */
export const VERIFIER_MEMORY_MB = 64;

/** The storage edge's Caddy memory limit, in MB: it serves one app's files or Garage alone. */
export const STORAGE_CADDY_MEMORY_MB = 64;

/** The verifier's internal network: no route out, and only Caddy beside it. */
const VERIFY = "verify";

/** The verifier is healthy once `/healthz` answers (busybox `wget` in the pinned Node image). */
const VERIFIER_HEALTHCHECK = {
  test: ["CMD", "wget", "-q", "-O", "/dev/null", `http://127.0.0.1:${VERIFIER_PORT}/healthz`],
  interval: "30s",
  timeout: "5s",
  retries: 3,
  start_period: "30s",
  start_interval: "1s",
};

/**
 * The storage edge's `compose.yaml` (project {@link STORAGE_EDGE_PROJECT}), with `caddyfile`, the
 * Caddyfile beside it.
 * - Caddy: the pinned image with 64 MB, ports 80, 443 and 443/udp, no capability but binding, its
 *   data in named volumes. For `sftp-links` it is in the `opscrew-storage` group and reads the
 *   files folder through a read-only bind that Docker must not create, so it can't start while the
 *   volume is missing (FR-7613); for `s3` it joins {@link STORAGE_EDGE_NETWORK}.
 * - The verifier (`sftp-links`): the pinned Node image running `verifier.mjs` as the deploy user,
 *   read-only, with no capability, on the internal network `verify` only, with no published port.
 *   It reads `keys/links.keys` through the `keys` folder, mounted read-only: the keys file is
 *   replaced by a rename, which a bind of the file alone would never show.
 *
 * Caddy publishes its ports through the external network {@link STORAGE_PUBLIC_NETWORK}.
 *
 * A changed Caddyfile or verifier changes its service's label, so Compose recreates it.
 */
export function renderStorageCompose(input: StorageEdgeInput, caddyfile: string): string {
  const links = input.kind === "sftp-links";
  const caddy = {
    image: IMAGES.caddy.ref,
    restart: "unless-stopped",
    ...memoryLimit(STORAGE_CADDY_MEMORY_MB),
    ports: ["80:80", "443:443", "443:443/udp"],
    ...(links ? { group_add: [String(input.gid)] } : {}),
    volumes: [
      ...(links
        ? [
            {
              type: "bind",
              source: `${input.root}/${input.app}/files`,
              target: FILES_IN_CADDY,
              read_only: true,
              bind: { create_host_path: false },
            },
          ]
        : []),
      "./Caddyfile:/etc/caddy/Caddyfile:ro",
      "caddy_data:/data",
      "caddy_config:/config",
    ],
    labels: { "dev.opscrew.caddyfile-sha256": sha256Hex(caddyfile) },
    networks: ["default", links ? VERIFY : STORAGE_EDGE_NETWORK],
    // Caddy's binary carries the binding capability: without it in the bounding set it can't run.
    cap_add: ["NET_BIND_SERVICE"],
    ...hardened({ noCapabilities: true }),
  };
  const verifier = {
    image: IMAGES.nodeAlpine.ref,
    restart: "unless-stopped",
    command: ["node", "/opt/verifier.mjs"],
    user: `${input.deployUid}:${input.deployGid}`,
    volumes: ["./verifier.mjs:/opt/verifier.mjs:ro", `./keys:${VERIFIER_KEYS_DIR}:ro`],
    healthcheck: VERIFIER_HEALTHCHECK,
    labels: { "dev.opscrew.verifier-sha256": sha256Hex(VERIFIER_SCRIPT) },
    networks: [VERIFY],
    read_only: true,
    ...memoryLimit(VERIFIER_MEMORY_MB),
    ...hardened({ noCapabilities: true }),
  };
  const header = [
    `OpsCrew's storage edge for ${input.app}; \`opscrew provision\` regenerates it.`,
    links
      ? `Caddy serves https://${input.hostname} from ${input.root}/${input.app}/files, read-only, each request checked by the link verifier first.`
      : `Caddy serves https://${input.hostname} from the Garage service ${input.garageService}, on the network ${STORAGE_EDGE_NETWORK}.`,
    ...(links
      ? [
          `The verifier has no published port and no route out. Its keys are in keys/links.keys beside this file, never in it.`,
        ]
      : []),
  ];
  return composeFile(header, {
    name: STORAGE_EDGE_PROJECT,
    services: links ? { caddy, [VERIFIER_SERVICE]: verifier } : { caddy },
    networks: {
      // Caddy's own, on which visitors over IPv6 keep their address: the `storage` step makes it.
      default: { name: STORAGE_PUBLIC_NETWORK, external: true },
      ...(links
        ? { [VERIFY]: { internal: true } }
        : { [STORAGE_EDGE_NETWORK]: { external: true } }),
    },
    volumes: { caddy_data: {}, caddy_config: {} },
  });
}
