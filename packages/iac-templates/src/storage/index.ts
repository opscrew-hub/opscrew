/**
 * The storage edge's files (feature 076): the Compose project on a storage server that the
 * `storage` host step installs in `/srv/storage-edge`, as `src/monitoring/` renders the stack its
 * host step installs.
 */
import { VERIFIER_SCRIPT } from "@opscrew/server-agent";
import { renderStorageCaddyfile } from "./caddyfile";
import { renderStorageCompose, type StorageEdgeInput } from "./compose";

export {
  STORAGE_CADDY_MEMORY_MB,
  STORAGE_EDGE_NETWORK,
  STORAGE_EDGE_PROJECT,
  type StorageEdgeInput,
  VERIFIER_MEMORY_MB,
} from "./compose";

/**
 * The storage edge's files, each with its path in the project's folder: `compose.yaml`, the
 * `Caddyfile`, and for `sftp-links` the link verifier `verifier.mjs`. None holds a secret: the
 * verifier reads its keys from `keys/links.keys`, which the deploy login writes beside them.
 */
export function renderStorageEdge(input: StorageEdgeInput): { path: string; content: string }[] {
  const caddyfile = renderStorageCaddyfile(input);
  return [
    { path: "compose.yaml", content: renderStorageCompose(input, caddyfile) },
    { path: "Caddyfile", content: caddyfile },
    ...(input.kind === "sftp-links" ? [{ path: "verifier.mjs", content: VERIFIER_SCRIPT }] : []),
  ];
}
