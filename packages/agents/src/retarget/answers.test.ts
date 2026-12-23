import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exportFacts, writeFactsFile } from "../shares/facts";
import { sharedServerProject } from "../testing";
import { moveServerAnswers } from "./answers";

describe("moveServerAnswers", () => {
  it("takes the first app's folder for a move beside it", async () => {
    const project = await sharedServerProject();
    const context = { root: project.deps.paths.root };
    const given = { "server.shares": project.ref.root };
    expect(await moveServerAnswers({ given, context })).toEqual({ sharedServer: project.ref });
  });

  it("stops before any change with the server's facts: the move beside an app reads its folder", async () => {
    const project = await sharedServerProject();
    const facts = await exportFacts({ ...project.deps, paths: project.first });
    const outside = await mkdtemp(join(tmpdir(), "opscrew-facts-"));
    const file = await writeFactsFile(project.deps.paths, join(outside, "shop.json"), facts);
    const context = { root: project.deps.paths.root };
    const given = { "server.shares": file };
    const error = await moveServerAnswers({ given, context }).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(
        'Moving this app beside another app needs the repository folder of "shop" on this computer',
      ),
      hint: expect.stringContaining(
        '`opscrew retarget --to own` with server.shares naming the repository folder of "shop"',
      ),
    });
    expect((error as Error).message).toMatch(/Nothing was changed\.$/);
  });
});
