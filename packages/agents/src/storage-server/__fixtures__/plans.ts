import type { DeployPlan } from "@opscrew/plan-schema";
import { networked } from "../../network/__fixtures__/plans";
import { HOST_KEY, testPlan } from "../../testing";

/** The storage server's public address, where OpsCrew logs in to it. */
export const FILES_HOST = "203.0.113.20";

/** The storage server's pinned host key, as the join records it on its address. */
export const FILES_KNOWN_HOSTS = `${FILES_HOST} ${HOST_KEY}\n`;

/**
 * The test plan on its private network, with the server `files` the user owns as its storage
 * server of kind `sftp-links`, and `env` added to the app's variables.
 */
export function linksPlan(env: DeployPlan["app"]["env"] = []): DeployPlan {
  const { network: _none, ...base } = testPlan({ domain: "shop.example.com", userSecret: false });
  return networked({
    ...base,
    app: { ...base.app, env: [...base.app.env, ...env] },
    servers: [
      {
        name: "files",
        target: { provider: "own", mode: "vps-compose", arch: "amd64" },
        storage: { kind: "sftp-links", hostname: "storage.shop.example.com", dir: "/mnt/files" },
      },
    ],
  }, { files: { udpPortsInUse: [], wireguardInterfaces: [] } }).plan;
}
