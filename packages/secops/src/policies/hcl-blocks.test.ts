import { describe, expect, it } from "vitest";
import { evaluateAwsRenderedFilesPolicies } from "./aws";
import { hclResourceBodies } from "./hcl-blocks";

const USER = "mongodbatlas_database_user";
const ACCESS = "mongodbatlas_project_ip_access_list";
const block = (type: string, ...lines: string[]) =>
  [`resource "${type}" "app" {`, ...lines.map((line) => `  ${line}`), "}", ""].join("\n");
const failed = (content: string) =>
  evaluateAwsRenderedFilesPolicies([{ path: "infra/database.tf", content }]).map(
    ({ policyId }) => policyId,
  );
const ROLES = ["roles {", '  role_name = "readWrite"', "}"];
const PASSWORD = "password = var.db_password";

describe("the policies of MongoDB Atlas on rendered HCL", () => {
  it.each([
    ["behind a nested block", block(USER, ...ROLES, PASSWORD)],
    ["behind an interpolation", block(USER, 'username = "opscrew_${var.environment}"', PASSWORD)],
    [
      "behind an interpolation with a string and a map of its own",
      block(USER, 'username = "${lookup({ a = "}" }, "a", "x")}"', PASSWORD),
    ],
    ["behind a brace in a string", block(USER, 'description = "ends here: }"', PASSWORD)],
    ["behind an escaped quote and a brace", block(USER, 'description = "\\"}"', PASSWORD)],
    ["behind an escaped template", block(USER, 'description = "$${ \\" }"', PASSWORD)],
    ["behind a brace in a comment", block(USER, "# }", "// }", "/* } */", PASSWORD)],
    ["behind a heredoc", block(USER, "description = <<-EOT", "}", 'a "quote', "EOT", PASSWORD)],
    ["without quoted labels", `resource ${USER} app {\n  ${ROLES.join("\n")}\n  ${PASSWORD}\n}\n`],
    ["in a block that nothing closes", `resource "${USER}" "app" {\n  ${PASSWORD}\n`],
    ["in the second of two", block(USER, "username = 1") + block(USER, ...ROLES, PASSWORD)],
    ["on one line", `resource "${USER}" "app" { password = "x" }`],
  ])("find a database user's password %s", (_, content) => {
    expect(failed(content)).toEqual(["aws-atlas-no-db-user-in-state"]);
  });

  it.each([
    ["a neighbour's", block(USER, ...ROLES, 'username = "role"') + block("random_thing", PASSWORD)],
    [
      "a neighbour's before it",
      block("random_thing", PASSWORD) + block(USER, 'description = "{"', ...ROLES),
    ],
    ["one in a comment", block(USER, `# ${PASSWORD}`)],
    ["one in a string", block(USER, `description = "${PASSWORD}"`)],
    ["another attribute", block(USER, 'password_policy = "x"', "same = password == 1")],
    ["a block in a comment", `/*\n${block(USER, PASSWORD)}*/\n`],
  ])("don't take %s for it", (_, content) => {
    expect(failed(content)).toEqual([]);
  });

  it("find an access list that is open to the internet, and no other block's address", () => {
    const open = "aws-atlas-private-network";
    for (const cidr of ["0.0.0.0/0", "::/0"]) {
      const line = `cidr_block = "${cidr}"`;
      const before = ["timeouts {", '  delete = "${var.wait}m"', "}"];
      expect(failed(block(ACCESS, ...before, line))).toEqual([open]);
      expect(failed(block(ACCESS, ...before) + block("aws_route", line))).toEqual([]);
      expect(failed(block(ACCESS, `# never ${cidr}`, "cidr_block = var.vpc"))).toEqual([]);
    }
  });
});

describe("hclResourceBodies", () => {
  it("gives each block's own body, with its strings blanked in its code", () => {
    const [one, ...more] = hclResourceBodies(
      `${block("a", "x {", '  y = "}"', "}")}${block("b", "z = 1")}`,
      "a",
    );
    expect(more).toEqual([]);
    expect(one?.text).toBe('\n  x {\n    y = "}"\n  }\n');
    expect(one?.code).toBe('\n  x {\n    y = " "\n  }\n');
  });
});
