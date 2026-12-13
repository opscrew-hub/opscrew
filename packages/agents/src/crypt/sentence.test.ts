/**
 * Feature 081 (T8113, FR-8106): verifies the shared locked-after-reboot sentence across all
 * three variants (check on, check off, and GitHub environment with reviewers).
 */
import { describe, expect, it } from "vitest";
import { lockedAfterRebootSentence, lockedSentenceForPlan } from "./sentence";

describe("lockedAfterRebootSentence (081, T8113)", () => {
  it("names deploy, the scheduled check interval, opscrew unlock and 503 when check is on", () => {
    expect(lockedAfterRebootSentence({ checkEnabled: true, intervalMinutes: 15 })).toBe(
      "After a reboot, the data stays locked until the next deploy, the scheduled check (every 15 minutes) or `opscrew unlock` opens it; until then the site answers 503.",
    );
    expect(lockedAfterRebootSentence({ checkEnabled: true, intervalMinutes: 60 })).toBe(
      "After a reboot, the data stays locked until the next deploy, the scheduled check (every 60 minutes) or `opscrew unlock` opens it; until then the site answers 503.",
    );
  });

  it("omits the scheduled check when observability.check is disabled", () => {
    expect(lockedAfterRebootSentence({ checkEnabled: false, intervalMinutes: 15 })).toBe(
      "After a reboot, the data stays locked until the next deploy or `opscrew unlock` opens it; until then the site answers 503.",
    );
  });

  it("notes that a GitHub environment with reviewers waits for approval", () => {
    const withCheck = lockedAfterRebootSentence({
      checkEnabled: true,
      intervalMinutes: 30,
      hasReviewers: true,
    });
    expect(withCheck).toContain("every 30 minutes");
    expect(withCheck).toContain("requires a reviewer");
    expect(withCheck).toContain("scheduled unlock job waits for that approval");

    const withoutCheck = lockedAfterRebootSentence({
      checkEnabled: false,
      hasReviewers: true,
    });
    expect(withoutCheck).not.toContain("scheduled check");
    expect(withoutCheck).toContain("requires a reviewer");
  });

  it("derives check status and interval from plan and repository visibility", () => {
    expect(
      lockedSentenceForPlan(
        { observability: { check: { enabled: true, intervalMinutes: 20 } } },
        { isPublic: false },
      ),
    ).toContain("every 20 minutes");
    expect(
      lockedSentenceForPlan({ observability: { check: { enabled: false } } }, { isPublic: true }),
    ).not.toContain("scheduled check");
    // Public repo defaults to 15 minutes for prod.
    expect(lockedSentenceForPlan({}, { isPublic: true })).toContain("every 15 minutes");
  });
});
