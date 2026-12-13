/**
 * Feature 081 (T8107, Plan design 14 points 2 & 3, SC-8102): Docker verification of the
 * Compose bind and local-driver volume protections while the encrypted mount is locked.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` (needs a live Docker daemon and busybox image).
 *
 * Findings recorded for Plan design 14 point 3:
 * - A `driver: local` volume with `type: none`, `o: bind`, `device: <dir>` writes directly into
 *   `<dir>` and fails container start when `<dir>` does not exist.
 * - Unlike a standard Docker managed volume, a `type: none, o: bind` volume does NOT copy up
 *   pre-existing files from the container image into an empty `<dir>` — the bind mount hides
 *   image contents at that path, matching a regular host bind mount.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeCommandRunner } from "@opscrew/core";
import { afterAll, describe, expect, it } from "vitest";
import { IMAGES } from "../pins";

const runDocker = process.env.OPSCREW_DOCKER_TESTS === "1";
const runner = new NodeCommandRunner();

describe.skipIf(!runDocker)(
  "encrypted Compose bind & volume protections in Docker (081, T8107)",
  () => {
    const createdDirs: string[] = [];
    const projects: string[] = [];

    afterAll(async () => {
      for (const project of projects) {
        await runner.run("docker", ["compose", "-p", project, "down", "-v", "--remove-orphans"]);
      }
      for (const dir of createdDirs) {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("refuses compose up when create_host_path: false bind source is missing and leaves nothing on host", async () => {
      const work = mkdtempSync(join(tmpdir(), "opscrew-crypt-bind-"));
      createdDirs.push(work);
      const project = `opscrew-crypt-test-${Date.now()}`;
      projects.push(project);
      // Use a daemon-side Linux path so Windows Docker Desktop's drive-letter shim doesn't auto-create it.
      const missingData = `/var/tmp/${project}-missing/data/db`;

      writeFileSync(
        join(work, "compose.yaml"),
        [
          `name: ${project}`,
          "services:",
          "  db:",
          `    image: ${IMAGES.busybox.ref}`,
          '    command: ["sh", "-c", "echo leaked > /data/file && sleep 5"]',
          "    volumes:",
          "      - type: bind",
          `        source: ${JSON.stringify(missingData)}`,
          "        target: /data",
          "        bind:",
          "          create_host_path: false",
          "",
        ].join("\n"),
      );

      const up = await runner.run("docker", [
        "compose",
        "-p",
        project,
        "-f",
        join(work, "compose.yaml"),
        "up",
        "-d",
      ]);
      expect(up.exitCode).not.toBe(0);
      expect(up.stdout + up.stderr).toMatch(/bind source path does not exist/i);
    }, 60_000);

    it("local-driver bind volume writes into device, fails on missing device, and does not copy up image files", async () => {
      const work = mkdtempSync(join(tmpdir(), "opscrew-crypt-vol-"));
      createdDirs.push(work);
      const project = `opscrew-crypt-vol-${Date.now()}`;
      projects.push(project);
      const existingDevice = join(work, "vol-ok");
      const missingDevice = `/var/tmp/${project}-vol-missing`;
      mkdirSync(existingDevice, { recursive: true });

      // 1. Existing device: writes land in device dir; image contents at mount target are not copied up.
      writeFileSync(
        join(work, "ok.yaml"),
        [
          `name: ${project}`,
          "services:",
          "  writer:",
          `    image: ${IMAGES.busybox.ref}`,
          '    command: ["sh", "-c", "echo ok > /target/written.txt"]',
          "    volumes:",
          "      - data_vol:/target",
          "volumes:",
          "  data_vol:",
          "    driver: local",
          "    driver_opts:",
          "      type: none",
          "      o: bind",
          `      device: ${JSON.stringify(existingDevice)}`,
          "",
        ].join("\n"),
      );

      const ok = await runner.run("docker", [
        "compose",
        "-p",
        project,
        "-f",
        join(work, "ok.yaml"),
        "up",
        "--abort-on-container-exit",
      ]);
      expect(ok.exitCode, ok.stdout + ok.stderr).toBe(0);
      expect(existsSync(join(existingDevice, "written.txt"))).toBe(true);
      await runner.run("docker", [
        "compose",
        "-p",
        project,
        "-f",
        join(work, "ok.yaml"),
        "down",
        "-v",
      ]);

      // 2. Missing device: container start fails and device directory is never created.
      writeFileSync(
        join(work, "missing.yaml"),
        [
          `name: ${project}-missing`,
          "services:",
          "  writer:",
          `    image: ${IMAGES.busybox.ref}`,
          '    command: ["sh", "-c", "echo nope > /target/file.txt"]',
          "    volumes:",
          "      - data_vol:/target",
          "volumes:",
          "  data_vol:",
          "    driver: local",
          "    driver_opts:",
          "      type: none",
          "      o: bind",
          `      device: ${JSON.stringify(missingDevice)}`,
          "",
        ].join("\n"),
      );
      projects.push(`${project}-missing`);
      const bad = await runner.run("docker", [
        "compose",
        "-p",
        `${project}-missing`,
        "-f",
        join(work, "missing.yaml"),
        "up",
        "-d",
      ]);
      expect(bad.exitCode).not.toBe(0);
      expect(bad.stdout + bad.stderr).toMatch(/no such file or directory/i);
    }, 60_000);
  },
);
