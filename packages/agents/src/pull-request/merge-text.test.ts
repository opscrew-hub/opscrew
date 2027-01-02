import { describe, expect, it } from "vitest";
import { sameText, withOwnPart } from "./merge-text";

const html = (open: string, part: string) => withOwnPart(open, part, "html");

describe("withOwnPart", () => {
  it("writes the part between two comments a reader doesn't see", () => {
    expect(html("", "**What changes**\n- one\n")).toBe(
      [
        "<!-- opscrew:begin OpsCrew updates this part. What you write above or below it stays. -->",
        "",
        "**What changes**",
        "- one",
        "",
        "<!-- opscrew:end -->",
      ].join("\n"),
    );
    expect(withOwnPart("", "x", "reference")).toBe(
      [
        "[//]: # (opscrew:begin OpsCrew updates this part. What you write above or below it stays.)",
        "",
        "x",
        "",
        "[//]: # (opscrew:end)",
      ].join("\n"),
    );
  });

  it("replaces its last part and keeps what stands above and below, whatever the line ends", () => {
    for (const comments of ["html", "reference"] as const) {
      const first = withOwnPart("", "old", comments);
      const edited = `Please wait for Ada.\n\n${first}\n\n- [x] asked Bo\n`.replaceAll(
        "\n",
        "\r\n",
      );
      const next = withOwnPart(edited, "new", comments);
      expect(next).toBe(
        `Please wait for Ada.\n\n${withOwnPart("", "new", comments)}\n\n- [x] asked Bo`,
      );
      expect(withOwnPart(next, "new", comments)).toBe(next);
      expect(sameText(next.replaceAll("\n", "\r\n"), next)).toBe(true);
    }
  });

  it("keeps everything when a marker is gone, and puts its part below", () => {
    const first = html("", "- old item");
    for (const marker of [/<!-- opscrew:begin.*\n/, /<!-- opscrew:end -->/]) {
      const next = html(`mine\n${first.replace(marker, "")}`, "new");
      expect(next).toContain("mine");
      expect(next).toContain("- old item");
      expect(next.match(/opscrew:begin/g)).toHaveLength(1);
      expect(next.match(/opscrew:end/g)).toHaveLength(1);
      expect(next.endsWith(html("", "new"))).toBe(true);
      // The next update finds its part again and keeps the rest.
      expect(html(next, "newer")).toBe(next.replace("\nnew\n", "\nnewer\n"));
    }
  });

  it("keeps the user's tick while the same item is there, and never ticks another", () => {
    const first = html("", "For you to check:\n- [ ] the pins\n- [ ] the rules");
    const ticked = first.replace("[ ] the pins", "[x] the pins");
    expect(html(ticked, "- [ ] the rules\n- [ ] the pins\n- [ ] the pins of others")).toBe(
      html("", "- [ ] the rules\n- [x] the pins\n- [ ] the pins of others"),
    );
    // What OpsCrew ticked itself is ticked, whatever the user did to it.
    expect(html(first.replace("- [ ] the pins", "- [ ] x"), "- [x] x")).toContain("- [x] x");
  });

  const OLD = [
    "This pull request updates the deployment of **shop** that OpsCrew generated from `opscrew/plan.yaml`:",
    "",
    "- The infrastructure code (works with OpenTofu and Terraform): `opscrew/infra/hetzner/main.tf`, `opscrew/infra/hetzner/b.tf` and 3 more.",
    "- The deploy workflow: `.github/workflows/opscrew-deploy.yml`.",
    "- `opscrew/secrets.sops.json`: the encrypted recovery copy of what OpsCrew keeps on your computer for this app (its generated secrets, the deploy key, the infrastructure state and its records). Only the age keys `opscrew/.sops.yaml` names open it; the names of the files in it are readable. `opscrew secrets restore` rebuilds them on another computer.",
    "- `opscrew/plan.yaml`: the deployment plan, with OpsCrew's records of the deployment.",
    "",
    "Nothing else is needed before merging: the deploy secrets are stored in GitHub Actions.",
    "",
    "Checked by OpsCrew:",
    "- [x] Every action the workflow uses is pinned to a commit SHA.",
    "",
    "Opened by OpsCrew 0.2.18.",
  ].join("\n");
  const PART =
    "**What changes**\n\nChecked by OpsCrew:\n- [x] Every action the workflow uses is pinned to a commit SHA.";

  it("replaces a text an older OpsCrew wrote, and keeps one somebody changed", () => {
    expect(html(OLD, PART)).toBe(html("", PART));
    expect(html(`${OLD.replaceAll("\n", "\r\n")}\r\n`, PART)).toBe(html("", PART));
    for (const edited of [
      `${OLD}\n\nMerge on Monday.`,
      `Merge on Monday.\n\n${OLD}`,
      OLD.replace("\nNothing else", "\nMerge on Monday.\nNothing else"),
      OLD.replace("- The deploy workflow:", "- NOTE The deploy workflow:"),
    ]) {
      expect(html(edited, PART)).toBe(`${edited}\n\n${html("", PART)}`);
    }
    expect(html("Somebody's own text", PART)).toBe(`Somebody's own text\n\n${html("", PART)}`);
  });

  it("carries a tick over from an older text too", () => {
    const old = OLD.replace("Checked by", "For you to check:\n- [x] the pins\n\nChecked by");
    expect(html(old, `${PART}\n- [ ] the pins`)).toContain("- [x] the pins");
  });
});
