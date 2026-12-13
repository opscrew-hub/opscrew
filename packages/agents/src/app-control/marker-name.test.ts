import { STOPPED_MARKER as HOST_STOPPED_MARKER } from "@opscrew/connector-ssh-host";
import { STOPPED_MARKER as TEMPLATES_STOPPED_MARKER } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";

describe("STOPPED_MARKER consistency across packages (T7908)", () => {
  it("keeps @opscrew/connector-ssh-host and @opscrew/iac-templates STOPPED_MARKER identical", () => {
    expect(HOST_STOPPED_MARKER).toBe(".stopped");
    expect(TEMPLATES_STOPPED_MARKER).toBe(HOST_STOPPED_MARKER);
  });
});
