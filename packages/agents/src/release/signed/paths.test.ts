// Feature 123: the host plans (ssh-host) and the program with its files (iac-templates) name the same places.
import {
  SIGNED_RELEASES_DIR,
  SIGNED_RELEASES_HOME,
  SIGNED_RELEASES_PROGRAM,
  SIGNED_RELEASES_STATE,
} from "@opscrew/connector-ssh-host";
import {
  BUILD_VALUES,
  RELEASE_HOME,
  SIGNED_RELEASE_PROGRAM,
  SIGNED_RELEASE_SCRIPT,
  SIGNED_RELEASE_UNITS,
  signedReleaseDir,
  signedReleaseState,
} from "@opscrew/iac-templates";
import { expect, it } from "vitest";

it("keeps the host plans and the program in step", () => {
  expect(SIGNED_RELEASES_PROGRAM).toBe(SIGNED_RELEASE_PROGRAM);
  expect(`${SIGNED_RELEASES_DIR}/shop`).toBe(signedReleaseDir("shop"));
  expect(`${SIGNED_RELEASES_STATE}/shop`).toBe(signedReleaseState("shop"));
  expect(SIGNED_RELEASES_HOME).toBe(RELEASE_HOME);
  expect(BUILD_VALUES).toBe(`${RELEASE_HOME}/build-values`);
  expect(Object.keys(SIGNED_RELEASE_UNITS).sort()).toEqual([
    "opscrew-signed-release@.service",
    "opscrew-signed-release@.timer",
  ]);
  expect(SIGNED_RELEASE_SCRIPT.startsWith("#!/bin/")).toBe(true);
});
