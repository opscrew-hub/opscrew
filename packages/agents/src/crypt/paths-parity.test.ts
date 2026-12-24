/**
 * Feature 081 (T8107, Plan design 7): guarantees the server-side encryption path constants
 * mirrored in `@opscrew/iac-templates` stay strictly identical to `@opscrew/connector-ssh-host`.
 */
import * as sshHost from "@opscrew/connector-ssh-host";
import * as iacTemplates from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";

describe("encryption path constants parity between ssh-host and iac-templates (081, T8107)", () => {
  it("matches every shared path constant and path builder", () => {
    expect(iacTemplates.CRYPT_DIR).toBe(sshHost.CRYPT_DIR);
    expect(iacTemplates.CRYPT_FILE_DIR).toBe(sshHost.CRYPT_FILE_DIR);
    expect(iacTemplates.UNLOCK_SCRIPT).toBe(sshHost.UNLOCK_SCRIPT);
    expect(iacTemplates.HEADER_SCRIPT).toBe(sshHost.HEADER_SCRIPT);
    expect(iacTemplates.UNLOCKED_DIR).toBe(sshHost.UNLOCKED_DIR);
    expect(iacTemplates.CRYPT_LOG).toBe(sshHost.CRYPT_LOG);
    expect(iacTemplates.CRYPT_MARKER_FILE).toBe(sshHost.CRYPT_MARKER_FILE);
    expect(iacTemplates.CRYPT_MOVE_FILE).toBe(sshHost.CRYPT_MOVE_FILE);
    expect(iacTemplates.CRYPT_MOVE_FILE).toBe(".crypt-move");
    expect(iacTemplates.CRYPT_TMPFILES_LINE).toBe(sshHost.CRYPT_TMPFILES_LINE);
    expect(iacTemplates.cryptMountPoint("shop")).toBe(sshHost.cryptMountPoint("shop"));
    expect(iacTemplates.cryptUnlockedMarker("shop")).toBe(sshHost.cryptUnlockedMarker("shop"));
  });
});
