// Feature 122, D4: every value of a deploy secret goes through one seam, which knows the app's own
// server. A new caller that writes to a Git host by itself fails here (T12204).
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PACKAGES = fileURLToPath(new URL("../../../", import.meta.url));
const SOURCES = ["agents/src", "cli/src", "mcp-server/src"];

/** The lines of the sources (no tests, no fakes) that match, by file. */
function callers(pattern: RegExp): Record<string, number> {
  const found: Record<string, number> = {};
  for (const dir of SOURCES) {
    for (const entry of readdirSync(join(PACKAGES, dir), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts"))
        continue;
      const file = join(entry.parentPath, entry.name);
      const path = relative(PACKAGES, file).replaceAll("\\", "/");
      if (path.includes("/testing/") || path.includes("/__fixtures__/")) continue;
      const count = readFileSync(file, "utf8").match(pattern)?.length ?? 0;
      if (count > 0) found[path] = count;
    }
  }
  return found;
}

describe("who writes a secret at a Git host (122, D4)", () => {
  it("is the seam, and those whose secret is never an app's deploy secret on its server", () => {
    expect(
      callers(
        /\.(?:setActionsSecret|setEnvironmentSecret|setSecret)\(|\b(?:sealed|sealedSecrets)\.seal\(/g,
      ),
    ).toEqual({
      // The seam: `setSecretAt` and both `set…DeploySecrets`, which refuse a secret of the server's.
      // The platform file also has the recovery key, refused before any change (`requireKeyOffGitHost`),
      // and the scheduled check's and the runs' own tokens.
      "agents/src/provision/secrets.ts": 5,
      "agents/src/provision/git-platform.ts": 3,
      // Only those at the Git host; the server's are split off before (`approveOnServer`).
      "agents/src/values/index.ts": 1,
      // A native game's RCON password; `onAppServer` takes the place of this writer.
      "agents/src/rotate/app-site.ts": 1,
      // The scheduled check's own secrets, which its run at the Git host reads.
      "agents/src/check/secrets.ts": 1,
      // The key of encrypted data, which the plan schema refuses beside `environment.secrets: server`.
      "agents/src/provision/data-encryption.ts": 2,
      "agents/src/rotate/data-key.ts": 1,
      // Off GitHub: the deploy key and the registry's login, which no deploy on the app's server reads
      // from a server plan (`onlyHere`; the schema refuses it on Azure DevOps), and the services'
      // rotation, which refuses a secret of the server's (`rotate/services-host.ts`).
      "agents/src/rotate/platform-host.ts": 1,
      // The recovery key of a run on GitHub, refused like the other platforms'.
      "cli/src/ui/recovery.ts": 1,
    });
  });

  it("calls the seam from these files alone, each of which writes the server's first or never has one", () => {
    expect(
      Object.keys(
        callers(/(?<!function )\b(?:setSecretAt|setDeploySecrets|setPlatformDeploySecrets)\(/g),
      ).sort(),
    ).toEqual(
      [
        // These write a server plan's on the server (`approveServerSecrets`).
        "agents/src/provision/run.ts",
        "agents/src/provision/secrets.ts",
        "agents/src/rotate/app-site.ts",
        "agents/src/rotate/edge-origin-token.ts",
        "agents/src/rotate/services-host.ts",
        "agents/src/values/index.ts",
        // Targets, previews, promotions and servers that the plan schema refuses beside it.
        "agents/src/aws/server.ts",
        "agents/src/hosting/common.ts",
        "agents/src/localhost/provision.ts",
        "agents/src/move/app-env.ts",
        "agents/src/previews/portainer-swarm.ts",
        "agents/src/previews/swarm.ts",
        "agents/src/provision/kubernetes-flow.ts",
        "agents/src/provision/own-swarm-repository.ts",
        "agents/src/provision/portainer-flow.ts",
        "agents/src/provision/promotion.ts",
        "agents/src/rotate/storage.ts",
        "agents/src/serverless/shared.ts",
        // The move to another Cloudflare account, whose finish writes a server plan's with
        // `storeWriteForB`; the credentials it adds are for deploys from outside the server.
        "agents/src/cloudflare-move/deploy-secrets.ts",
        // The move to another server, which writes a server plan's with `writeNewStore`.
        "agents/src/retarget/steps.ts",
        // The way to the server, which a deploy that runs on it doesn't need.
        "agents/src/rotate/infra.ts",
        "agents/src/rotate/keys.ts",
        "agents/src/rotate/tokens.ts",
      ].sort(),
    );
  });
});
