// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL interpolations, not JS templates.
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { applyAwsOverrides, designAwsTarget, renderAwsDeployWorkflow, renderAwsHcl } from "./index";

/**
 * Lambda takes an image only from a private ECR repository in its own region, so a `lambda-web`
 * function can't start from a placeholder: the first plan leaves it out until the app's first
 * image is in its repository (specs/034-aws/plan.md, "Decisions after 0.2.13", #87).
 */

const IMAGE =
  "123456789012.dkr.ecr.us-east-1.amazonaws.com/opscrew-shop-prod@sha256:" + "a".repeat(64);

function lambdaTarget() {
  const { target } = designAwsTarget({
    facts: { appKind: "fullstack", languages: ["typescript"], services: [], cronJobs: [] },
    requirements: {
      region: "us-east" as const,
      expectedMonthlyUsers: "1k-10k" as const,
      uptime: "standard" as const,
      dataCriticality: "important" as const,
      budgetMonthly: { amount: 80, currency: "USD" as const },
    },
    preset: "lean",
  });
  return applyAwsOverrides(target, ["compute.service=lambda-web"]).target;
}

function deployStep(): string {
  const workflow = renderAwsDeployWorkflow({
    appName: "shop",
    environment: "prod",
    workflowPath: ".github/workflows/opscrew-deploy.yml",
    branch: "main",
    target: lambdaTarget(),
    healthPath: "/up",
  }).content;
  return workflow.slice(workflow.indexOf("Update Lambda Web Function revision"));
}

const BASH = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
const HAS_BASH = spawnSync(BASH, ["-c", "true"]).status === 0;

/**
 * Runs the deploy's step with stand-ins for AWS and the app, which answers with `status` after
 * `seconds`.
 */
function runDeploy(status: string, seconds = 0) {
  const step = deployStep();
  const script = step.slice(step.indexOf("run: |") + "run: |".length).replace(/^ {10}/gm, "");
  const standIns = `
aws() {
  echo "aws $*" >&2
  case "$2" in
    get-function) echo '{"Code":{"ImageUri":"repo@sha256:old"}}' ;;
    get-function-url-config) echo "https://fn.example/" ;;
  esac
}
jq() { cat > /dev/null; echo "repo@sha256:old"; }
curl() {
  echo "curl \${*: -1}" >&2
  # In a file, as curl runs in a shell of its own there.
  echo ${seconds} >> "$TOOK"
  printf '%s' '${status}'; [ '${status}' != 000 ]
}
sleep() {
  while read -r TAKEN; do SECONDS=$((SECONDS + TAKEN)); done < "$TOOK"
  : > "$TOOK"
  SECONDS=$((SECONDS + $1))
}
TOOK="$(mktemp)"
trap 'rm -f "$TOOK"' EXIT
SERVICE_NAME=opscrew-shop-prod HEALTH_PATH=/up IMAGE_URI=repo@sha256:new
`;
  const done = spawnSync(BASH, ["-c", standIns + script], { encoding: "utf8" });
  const calls = done.stderr.split("\n").filter((line) => /update-function-code|curl/.test(line));
  return { status: done.status, said: done.stdout, calls };
}

function render(appImage?: string): Map<string, string> {
  return new Map(
    renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: "infra",
      target: lambdaTarget(),
      domain: "shop.example.com",
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      ...(appImage === undefined ? {} : { appImage }),
    }).map((f) => [f.path, f.content]),
  );
}

describe("034 AWS lambda-web waits for the app's first image (#87)", () => {
  it("leaves the function, its URL and app_endpoint out of the first plan, and keeps the rest", () => {
    const files = render();
    const all = [...files.values()].join("\n");
    expect(all).not.toContain('resource "aws_lambda_function" "app"');
    expect(all).not.toContain('resource "aws_lambda_function_url" "app"');
    expect(all).not.toContain("aws_lambda_function");
    expect(files.get("infra/outputs.tf")).not.toContain('output "app_endpoint"');
    // The repository the first deploy pushes to, and what the function will need, are planned.
    expect(all).toContain('resource "aws_ecr_repository" "app"');
    expect(all).toContain('resource "aws_iam_role" "lambda_exec"');
    expect(all).toContain('resource "aws_cloudwatch_log_group" "lambda"');
  });

  it("with the app's image, plans the function from the repository's newest image and keeps each deploy's", () => {
    const files = render(IMAGE);
    const compute = files.get("infra/compute.tf") ?? "";
    expect(compute).toContain('data "aws_ecr_image" "app"');
    expect(compute).toContain('repository_name = "opscrew-${var.app_name}-${var.environment}"');
    expect(compute).toContain("most_recent     = true");
    expect(compute).toContain("image_uri     = data.aws_ecr_image.app.image_uri");
    expect(compute).toContain("ignore_changes = [image_uri]");
    expect(compute).not.toContain("var.app_image");
    expect(compute).toContain('resource "aws_lambda_function_url" "app"');
    expect(files.get("infra/outputs.tf")).toContain('output "app_endpoint"');
  });

  it("renders the same files for any later image, so a deploy never makes the HCL drift", () => {
    const later = `${IMAGE.slice(0, -64)}${"b".repeat(64)}`;
    expect([...render(later)]).toEqual([...render(IMAGE)]);
  });

  it("the first deploy pushes the image and, with no function yet, says to run provision again", () => {
    const step = deployStep();
    expect(step).toContain('aws lambda get-function --function-name "$SERVICE_NAME"');
    expect(step).toContain("ResourceNotFoundException");
    expect(step).toContain(
      "::notice title=Run provision again::The app's first image is pushed. Run npx opscrew provision again to create the Lambda function from it.",
    );
    // The check comes before the update, which runs only when the function exists.
    expect(step.indexOf("get-function")).toBeLessThan(step.indexOf("update-function-code"));
  });

  it.skipIf(!HAS_BASH)(
    "puts the earlier image back when the new one never answers (#540)",
    () => {
      const update = (image: string) =>
        `aws lambda update-function-code --function-name opscrew-shop-prod --image-uri repo@sha256:${image}`;
      const ask = "curl https://fn.example/up";
      // Any answer of the app's own is a start, also one that asks for a sign-in.
      expect(runDeploy("401")).toEqual({ status: 0, said: "", calls: [update("new"), ask] });
      for (const status of ["502", "000"]) {
        const failed = runDeploy(status);
        expect(failed.status).toBe(1);
        expect(failed.calls.at(-1)).toBe(update("old"));
        expect(failed.calls.filter((call) => call === ask)).toHaveLength(12);
        expect(failed.said).toContain(
          "so the version before it runs again. If the new version changed the database, that stays.",
        );
      }
      // "For 2 minutes" is about that, also when each try takes as long as it may.
      const slow = runDeploy("502", 30).calls.filter((call) => call === ask);
      expect(slow).toHaveLength(3);
      // The role may ask for the function's address, and for no other's.
      const role = render().get("infra/iam-oidc.tf") ?? "";
      expect(role).toMatch(/"lambda:GetFunctionUrlConfig"\s+\]\s+Resource = ".*resource_name}"/);
    },
    60_000,
  );
});
