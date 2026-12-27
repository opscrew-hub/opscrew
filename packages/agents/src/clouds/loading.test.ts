/**
 * The clouds' code imports most of what asks the table, so each module here has to load first
 * without reading another that isn't loaded yet. Each in a fresh process, whose loader keeps the
 * order that Node itself has.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

const ENTRIES = ["aws/cloud", "azure/cloud", "gcp/cloud"];
const CALLERS = [
  "advise/cloud",
  "app-control/cloud",
  "drift/cloud",
  "logs/cloud",
  "retarget/managed",
  "retarget/managed-back",
  "retarget/managed-side",
  "retarget/managed-switch",
  "rotate/cloud",
  "rotate/cloud-database",
  "shared/cloud-bucket",
  "shared/cloud-bucket-life",
  "shared/managed-cloud",
  "shared/release-task",
  "snapshot/cloud",
  "snapshot/cloud-files",
  "snapshot/cloud-restore",
  "status/cloud",
  "verify/run",
];

describe("the table of clouds", () => {
  it.each(["index", "clouds/index", ...ENTRIES, ...CALLERS])(
    "loads when %s is imported first",
    (file) => {
      const first = new URL(`../${file}.ts`, import.meta.url).href;
      const table = new URL("./index.ts", import.meta.url).href;
      const script = `await import(${JSON.stringify(first)});
const { cloudOf } = await import(${JSON.stringify(table)});
console.log(["aws", "azure", "gcp"].map((id) => cloudOf(id).account).join());`;
      const args = ["--import", loader, "--input-type=module", "-e", script];
      const { stdout, stderr } = spawnSync(process.execPath, args, { encoding: "utf8" });
      expect(`${stdout}${stderr}`.trim()).toBe(
        "AWS account,Azure subscription,Google Cloud project",
      );
    },
  );
});
