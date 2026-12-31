/**
 * The uptime Worker's texts and thresholds are copies of the scheduled check's (the Worker's
 * script has no imports): each one is compared with check.mjs's, as ssh-host compares
 * `UPTIME_REPORT_READ` with `CHECK_KEY_COMMAND`.
 */
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import * as check from "../../check/check.mjs";
import * as worker from "../../uptime/worker.mjs";
import { CHECK_THRESHOLDS } from "../check";

it("the Worker knows Cloudflare Access's login page as check.mjs does", () => {
  expect(String(worker.isAccessLogin)).toBe(String(check.isAccessLogin));
  expect(String(worker.isOpenAnswer)).toBe(String(check.isOpenAnswer));
});

it("the Worker's drill failures, controller alerts, hints, credential dates and thresholds are check.mjs's", () => {
  expect(worker.DRILL_FAILURES).toEqual(check.DRILL_FAILURES);
  expect(worker.CONTROLLER_ALERTS).toEqual(check.CONTROLLER_ALERTS);
  expect(worker.HINTS).toEqual({
    disk: check.DISK_HINT,
    snapshot: check.SNAPSHOT_HINT,
    drill: check.DRILL_HINT,
    certificate: check.CERTIFICATE_HINT,
    controller: check.CONTROLLER_HINT,
  });
  // check.mjs keeps these two to itself.
  const source = readFileSync(new URL("../../check/check.mjs", import.meta.url), "utf8");
  const texts = Object.values(worker.POOL_ALERTS).flatMap(({ title, what }) => [title, what]);
  expect(Object.keys(worker.POOL_ALERTS)).toEqual(["refused-state", "refused-budget"]);
  for (const text of [...texts, worker.POOL_HINT]) expect(source).toContain(`"${text}"`);
  expect(worker.CREDENTIAL_DATES).toEqual(check.CREDENTIAL_DATES);
  expect({
    diskWarn: worker.DISK_WARN,
    diskHigh: worker.DISK_HIGH,
    certDays: worker.CERT_DAYS,
  }).toEqual({
    diskWarn: CHECK_THRESHOLDS.diskWarn,
    diskHigh: CHECK_THRESHOLDS.diskHigh,
    certDays: CHECK_THRESHOLDS.certDays,
  });
});
