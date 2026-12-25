import { it } from "vitest";
import { run } from "./__fixtures__/assert";
import { backHarness } from "./__fixtures__/cloud-back";

it("debug", async () => {
  const h = await backHarness();
  await run(h, { to: h.to });
  const one = await h.git(h.root, "log", "--stat", "-4", "--format=%h %D %s");
  await h.merge();
  const two = await run(h);
  const log = await h.git(h.bare, "log", "--all", "--stat", "-6", "--format=%h %D %s");
  const diff = await h.git(h.root, "show", "HEAD");
  throw new Error(
    [
      one,
      "=====",
      JSON.stringify(two),
      log,
      "=====",
      diff.slice(0, 6000),
      h.reporter.text().slice(-3000),
    ].join("\n"),
  );
});
