/**
 * Feature 081 (T8108): the reverse proxy's 503 locked page for Caddy and nginx, the edge
 * Compose read-only mount of `/run/opscrew/unlocked`, and byte-for-byte parity for plans without
 * `dataEncryption` (SC-8106).
 */
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { renderCaddyfile, renderEdgeSite } from "../runtime";
import { UNLOCKED_DIR } from "../runtime/crypt-paths";
import { renderWorkflowFiles } from "../workflow";
import { renderEdgeCompose } from "./index";
import {
  LOCKED_CACHE_CONTROL,
  LOCKED_MESSAGE,
  LOCKED_RETRY_AFTER_SECONDS,
  UNLOCKED_EDGE_MOUNT,
} from "./locked";

function encryptedPlan(edge: "caddy" | "nginx", extra: Record<string, unknown> = {}) {
  const base = testPlan({ provider: "hetzner", domain: "example.com", www: true });
  return DeployPlanSchema.parse({
    ...base,
    target: { ...base.target, edge },
    dataEncryption: { backing: "file", sizeGb: 20 },
    ...extra,
  });
}

describe("edge locked page (081, T8108)", () => {
  it("mounts /run/opscrew/unlocked read-only on Caddy and nginx edges for encrypted plans", () => {
    for (const edge of ["caddy", "nginx"] as const) {
      const plan = encryptedPlan(edge);
      const doc = parse(renderEdgeCompose(plan).content) as {
        services: Record<string, { volumes: string[] }>;
      };
      expect(doc.services[edge]?.volumes, edge).toContain(UNLOCKED_EDGE_MOUNT);
    }
  });

  it("renders Caddy file matcher and 503 locked page on primary and www hosts", () => {
    const plan = encryptedPlan("caddy");
    const caddy = renderCaddyfile(plan, testContext()).content;
    expect(caddy).toContain(`root ${UNLOCKED_DIR}`);
    expect(caddy).toContain("try_files /shop");
    expect(caddy).toContain("handle @locked {");
    expect(caddy).toContain(`header Retry-After "${LOCKED_RETRY_AFTER_SECONDS}"`);
    expect(caddy).toContain(`header Cache-Control "${LOCKED_CACHE_CONTROL}"`);
    expect(caddy).toContain(LOCKED_MESSAGE);
    expect(caddy).toContain("503");
    // Both the primary site block and the www redirect block check @locked.
    expect(caddy.match(/handle @locked \{/g)?.length).toBe(2);
    // Security headers remain outside the handle block so 503 responses keep HSTS and nosniff.
    expect(caddy).toContain('Strict-Transport-Security "max-age=31536000; includeSubDomains"');
  });

  it("renders nginx -f check and @opscrew_locked 503 location on primary and www hosts", () => {
    const plan = encryptedPlan("nginx");
    const site = renderEdgeSite(plan, testContext()).find((f) => f.path.endsWith("/shop.conf"));
    if (site === undefined) throw new Error("expected shop.conf");
    expect(site.content).toContain("error_page 553 =503 @opscrew_locked;");
    expect(site.content).toContain(`if (!-f ${UNLOCKED_DIR}/shop) {`);
    expect(site.content).toContain("return 553;");
    expect(site.content).toContain("location @opscrew_locked {");
    expect(site.content).toContain("auth_basic off;");
    expect(site.content).toContain(
      `add_header Retry-After "${LOCKED_RETRY_AFTER_SECONDS}" always;`,
    );
    expect(site.content).toContain(`add_header Cache-Control "${LOCKED_CACHE_CONTROL}" always;`);
    expect(site.content).toContain(LOCKED_MESSAGE);
    // Both the served host and the www redirect host check the marker.
    expect(site.content.match(/if \(!-f \/run\/opscrew\/unlocked\/shop\)/g)?.length).toBe(2);
  });

  it("answers 503 on the health path even when HTTP Basic Auth is enabled", () => {
    const basicAuth = { realm: "Staging", username: "admin" };
    const caddyPlan = encryptedPlan("caddy", { security: { ...testPlan().security, basicAuth } });
    const caddy = renderCaddyfile(caddyPlan, testContext()).content;
    // @locked handle precedes the unlocked handle containing basic_auth.
    expect(caddy.indexOf("handle @locked {")).toBeLessThan(caddy.indexOf("basic-auth.caddy"));

    const nginxPlan = encryptedPlan("nginx", { security: { ...testPlan().security, basicAuth } });
    const nginx = renderEdgeSite(nginxPlan, testContext()).find((f) =>
      f.path.endsWith("/shop.conf"),
    );
    if (nginx === undefined) throw new Error("expected shop.conf");
    // Server-level `if (!-f ...)` runs before `location = /health` and `@opscrew_locked` disables auth_basic.
    const healthPath = nginxPlan.app.healthPath ?? "/health";
    expect(nginx.content.indexOf("if (!-f /run/opscrew/unlocked/shop)")).toBeLessThan(
      nginx.content.indexOf(`location = ${healthPath}`),
    );
    expect(nginx.content).toContain("auth_basic off;");
  });

  it("leaves unencrypted plans' edge compose and site files unchanged (SC-8106)", () => {
    for (const edge of ["caddy", "nginx"] as const) {
      const base = testPlan({ provider: "hetzner", domain: "example.com", www: true });
      const plain = DeployPlanSchema.parse({ ...base, target: { ...base.target, edge } });
      expect(renderEdgeCompose(plain).content).not.toContain(UNLOCKED_DIR);
      for (const file of renderEdgeSite(plain, testContext())) {
        expect(file.content).not.toContain(UNLOCKED_DIR);
        expect(file.content).not.toContain("@locked");
        expect(file.content).not.toContain("@opscrew_locked");
        expect(file.content).not.toContain(LOCKED_MESSAGE);
      }
      // Finding 15: install_edge on a shared server preserves the mount whenever any app has .crypt.
      const wf = renderWorkflowFiles(plain, testContext())
        .map((f) => f.content)
        .join("\n");
      expect(wf).toContain("for _cd in ../*/.crypt; do");
      expect(wf).toContain(UNLOCKED_EDGE_MOUNT);
    }
  });
});
