import { describe, expect, it } from "vitest";
import { oldCommitsNote } from "../secrets/copy";
import { sameText, withOwnPart } from "./merge-text";
import { isOwnTitle } from "./old-text";

/** What the branch of these tests changes, as an older text lists it. */
const OWN = {
  app: "shop",
  paths: [
    "opscrew/infra/hetzner/main.tf",
    "opscrew/infra/hetzner/b.tf",
    ".github/workflows/opscrew-deploy.yml",
  ],
};
const html = (open: string, part: string) => withOwnPart(open, part, "html", OWN);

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

  it("keeps every older line somebody changed, wherever in it the change is", () => {
    const changed = (from: string, to: string) => {
      expect(OLD).toContain(from);
      return OLD.replace(from, to);
    };
    for (const edited of [
      changed("from `opscrew/plan.yaml`:", "from `opscrew/plan.yaml`: (ask Ada before you merge)"),
      changed(
        "rebuilds them on another computer.",
        "rebuilds them on another computer. Bo has the key.",
      ),
      changed("stored in GitHub Actions.", "stored in GitHub Actions and Bo checked them."),
      changed("records of the deployment.", "records of the deployment. Read the cost first!"),
      changed("pinned to a commit SHA.", "pinned to a commit SHA, says Ada."),
      changed("and 3 more.", "and 3 more. Skip b.tf."),
      changed("Opened by OpsCrew 0.2.18.", "Opened by OpsCrew 0.2.18. Merge on Monday."),
      changed("\nChecked by", "\n- `look at the prices`\n\nChecked by"),
      changed("\nChecked by", "\n- `docs/prices.md`\n\nChecked by"),
      changed("**shop**", "**the shop**"),
    ]) {
      expect(html(edited, PART)).toBe(`${edited}\n\n${html("", PART)}`);
    }
  });

  it("knows the older texts of the other commands whole", () => {
    const end = "Opened by OpsCrew 0.2.18.";
    const copy = "opscrew/secrets.sops.json";
    for (const old of [
      [
        "This merge request moves the encrypted recovery copy of this app's secrets to a new age key.",
        "",
        `- \`${copy}\`: the copy, encrypted again to the new key.`,
        "- `opscrew/.sops.yaml`: the keys that open the copy from now on. The backup key, if there is one, is kept.",
        "- `opscrew/credentials.yaml`: when the key was rotated (no value).",
        "- `.gitattributes`: keeps the copy's line endings as they are.",
        "",
        oldCommitsNote(copy),
      ],
      [
        "The rotation of db and cache of shop in prod is done; merging this tells the other computers you work from.",
        "",
        "- `opscrew/credentials.yaml`: when it was rotated (no value).",
        `- \`${copy}\`: the encrypted recovery copy, brought up to date.`,
        "- The plan and the infrastructure's variables, where the rotation changed them (public keys only).",
      ],
      [
        "This pull request writes the pipeline files of **shop** again from `opscrew/plan.yaml` (`opscrew workflows update`), so they follow its `cicd.skipPaths` and `app.sharedPaths`. It changes no infrastructure, server, DNS record, or GitHub secret, variable or environment.",
        "",
        "- `.github/workflows/opscrew-deploy.yml`",
        "",
        "Merging it deploys the same code once, because the deploy workflow is in its own push filter. To skip that run, put `[skip ci]` in the merge commit's message.",
      ],
    ]) {
      const text = [...old, "", end].join("\n");
      expect(html(text, PART)).toBe(html("", PART));
      expect(html(text.replace("\n\n", "\n\nNot before Monday.\n"), PART)).toContain(
        "Not before Monday.",
      );
    }
  });

  it("keeps words between two of its parts when the first one's end is gone", () => {
    const first = html("", "- old item").replace("\n<!-- opscrew:end -->", "");
    const next = html(`${first}\nAda: wait for the prices.\n\n${html("", "- later item")}`, "new");
    expect(next).toContain("Ada: wait for the prices.");
    expect(next).toContain("- old item");
    expect(next).not.toContain("- later item");
    expect(next.endsWith(html("", "new"))).toBe(true);
    expect(next.match(/opscrew:begin/g)).toHaveLength(1);
  });

  it("takes no marker in a code block for its own", () => {
    for (const fence of ["```", "~~~~"]) {
      const quoted = `How it works:\n${fence}html\n${html("", "quoted")}\n${fence}\nAda`;
      const next = html(quoted, "new");
      expect(next).toBe(`${quoted}\n\n${html("", "new")}`);
      expect(html(next, "newer")).toBe(`${quoted}\n\n${html("", "newer")}`);
    }
    // A block nobody closed would have OpsCrew's part in it, which would then be added every time.
    const open = html("```\nmine", "new");
    expect(html(open, "newer")).toBe(html("```\nmine", "newer"));
  });

  it("carries a tick over from an older text too", () => {
    const old = OLD.replace("Checked by", "For you to check:\n- [x] the pins\n\nChecked by");
    expect(html(old, `${PART}\n- [ ] the pins`)).toContain("- [x] the pins");
  });
});

describe("isOwnTitle", () => {
  it("knows each title OpsCrew gives, whole", () => {
    for (const title of [
      "OpsCrew: deployment infrastructure for shop",
      "OpsCrew: update the deployment of shop",
      "OpsCrew: add 2 environment variables for shop",
      "OpsCrew: new values for 1 environment variable of shop",
      "OpsCrew: the recovery copy's keys for shop",
      "OpsCrew: the pipeline files for shop",
      "OpsCrew: the promotion of db and cache for shop",
      "OpsCrew: rotated db and deploy-key of shop in prod",
      "OpsCrew: remove the outside check",
      "OpsCrew: prepare the app for deployment",
      "Add OpsCrew deployment setup for shop",
      "Rotate the recovery copy's key",
    ]) {
      expect(isOwnTitle(title, "shop"), title).toBe(true);
      expect(isOwnTitle(`${title} (after Monday)`, "shop"), title).toBe(false);
    }
    expect(isOwnTitle("OpsCrew: sign-in for shop", "shop")).toBe(false);
    expect(isOwnTitle("OpsCrew: update the deployment of shopping", "shop")).toBe(false);
  });
});
