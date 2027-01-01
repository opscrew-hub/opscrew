// #774: a move keeps the login of the copies off the server (`snapshots.offsite`) in the secrets.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { findExecutable, generateAgeIdentity } from "@opscrew/core";
import { OFFSITE_ENV_SECRET } from "@opscrew/iac-templates";
import { type DeployPlan, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { sopsConfigFile } from "../secrets/store";
import { OFFSITE_ENV } from "../snapshot/__fixtures__/bucket";
import { pairHarness } from "./__fixtures__/pairs";
import { storeDeploySecrets } from "./steps";

describe.skipIf(!findExecutable("git"))("the off-server copies' login in a move", () => {
  for (const which of ["new", "old"] as const) {
    it(`stays at GitHub when the secrets point to the ${which} server`, async () => {
      const h = await pairHarness("hetzner", "own", { step: "created" });
      const plan: DeployPlan = {
        ...h.session.plan,
        snapshots: {
          offsite: { provider: "hetzner", bucket: "shop-backups", region: "fsn1", days: 30 },
        } as DeployPlan["snapshots"],
      };
      await writeArtifact("plan", h.paths.files.plan, plan);
      h.session.plan = plan;
      Object.assign(h.deps.env, OFFSITE_ENV);
      const sops = sopsConfigFile([generateAgeIdentity().recipient]);
      const file = join(h.paths.root, sops.path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, sops.content);
      // As provision left it.
      await writeFile(
        h.paths.files.deploySecrets,
        JSON.stringify({ host: "x", repo: "acme/shop", names: [OFFSITE_ENV_SECRET] }),
      );
      h.github.secrets.set(OFFSITE_ENV_SECRET, "as provision stored it");
      await storeDeploySecrets(h.session, which);
      expect(h.github.secrets.get(OFFSITE_ENV_SECRET)).toContain("fsn1");
      // An abort goes on without the login, and what GitHub has stays.
      if (which === "new") return;
      h.github.secrets.set(OFFSITE_ENV_SECRET, "as provision stored it");
      for (const name of Object.keys(OFFSITE_ENV)) delete h.deps.env[name];
      await storeDeploySecrets(h.session, which);
      expect(h.github.secrets.has(OFFSITE_ENV_SECRET)).toBe(true);
    });
  }
});
