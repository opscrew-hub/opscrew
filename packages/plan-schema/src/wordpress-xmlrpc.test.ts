// Feature 083 (T8315): `security.wordpressXmlrpc`, which leaves a WordPress site's `/xmlrpc.php`
// open behind the edge's probe rule (Jetpack and the WordPress mobile apps need it).
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { DeployPlanSchema, parseArtifact, serializeArtifact } from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const text = () => readFile(new URL("plan.yaml", FIXTURES), "utf8");
const validPlan = async () => parseArtifact("plan", await text(), "fixture");

describe("security.wordpressXmlrpc", () => {
  it("is absent by default, in the parsed plan and in the file written from it", async () => {
    const plan = await validPlan();
    expect(plan.security).not.toHaveProperty("wordpressXmlrpc");
    expect(serializeArtifact("plan", plan)).not.toContain("wordpressXmlrpc");
  });

  it("is kept as written, on and off", async () => {
    const plan = await validPlan();
    for (const wordpressXmlrpc of [true, false]) {
      const parsed = DeployPlanSchema.parse({
        ...plan,
        security: { ...plan.security, wordpressXmlrpc },
      });
      expect(parsed.security.wordpressXmlrpc).toBe(wordpressXmlrpc);
      const written = serializeArtifact("plan", parsed);
      expect(written).toContain(`wordpressXmlrpc: ${wordpressXmlrpc}`);
      expect(parseArtifact("plan", written, "plan.yaml").security.wordpressXmlrpc).toBe(
        wordpressXmlrpc,
      );
    }
  });

  it("is on without the probe rule too, where it changes nothing", async () => {
    const plan = await validPlan();
    const parsed = DeployPlanSchema.parse({
      ...plan,
      security: { ...plan.security, wafCustomRules: false, wordpressXmlrpc: true },
    });
    expect(parsed.security).toMatchObject({ wafCustomRules: false, wordpressXmlrpc: true });
  });

  it("refuses anything but true or false", async () => {
    const plan = await validPlan();
    for (const wordpressXmlrpc of ["yes", "true", 1, null, ["/xmlrpc.php"]]) {
      const result = DeployPlanSchema.safeParse({
        ...plan,
        security: { ...plan.security, wordpressXmlrpc },
      });
      expect(result.success).toBe(false);
      expect(result.error?.issues.map((issue) => issue.path.join("."))).toEqual([
        "security.wordpressXmlrpc",
      ]);
    }
  });
});
