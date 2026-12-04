// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL interpolations, not JS templates.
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
    const workflow = renderAwsDeployWorkflow({
      appName: "shop",
      environment: "prod",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
      branch: "main",
      target: lambdaTarget(),
    }).content;
    const step = workflow.slice(workflow.indexOf("Update Lambda Web Function revision"));
    expect(step).toContain('aws lambda get-function --function-name "$SERVICE_NAME"');
    expect(step).toContain("ResourceNotFoundException");
    expect(step).toContain(
      "::notice title=Run provision again::The app's first image is pushed. Run npx opscrew provision again to create the Lambda function from it.",
    );
    // The check comes before the update, which runs only when the function exists.
    expect(step.indexOf("get-function")).toBeLessThan(step.indexOf("update-function-code"));
  });
});
