import { describe, expect, it } from "vitest";
import { applyAwsOverrides, designAwsTarget, renderAwsDeployWorkflow, renderAwsHcl } from "./index";

/**
 * A Lightsail deploy serves the app (#87): the container service pulls the app's image straight
 * from its ECR repository, and each deployment opens the app's port and names it as the public
 * endpoint, with a health check on the app's health route (both from the plan).
 */

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 200, currency: "USD" as const },
};

function lightsailTarget() {
  const designed = designAwsTarget({
    facts: { appKind: "fullstack", languages: ["typescript"], services: [], cronJobs: [] },
    requirements,
    preset: "lean",
  });
  return applyAwsOverrides(designed.target, ["compute.service=lightsail-containers"]).target;
}

function hcl(): Map<string, string> {
  const files = renderAwsHcl({
    appName: "shop",
    environment: "prod",
    infraDir: "infra",
    target: lightsailTarget(),
    github: { owner: "acme", repo: "shop", environmentName: "prod" },
    containerPort: 3000,
  });
  return new Map(files.map((f) => [f.path, f.content]));
}

function deployStep(extra: { containerPort?: number; healthPath?: string } = {}): string {
  const content = renderAwsDeployWorkflow({
    appName: "shop",
    environment: "prod",
    workflowPath: ".github/workflows/opscrew-deploy.yml",
    branch: "main",
    target: lightsailTarget(),
    ...extra,
  }).content;
  return content.slice(content.indexOf("- name: Deploy the image to Lightsail"));
}

describe("034 Lightsail deploys serve the app (#87)", () => {
  it("lets the container service pull the app's image from its ECR repository", () => {
    const compute = hcl().get("infra/compute.tf") ?? "";
    expect(compute).toMatch(
      /private_registry_access \{\n\s+ecr_image_puller_role \{\n\s+is_active = true\n\s+\}\n\s+\}/,
    );
    expect(compute).toContain('resource "aws_ecr_repository_policy" "lightsail_pull"');
    expect(compute).toContain("repository = aws_ecr_repository.app.name");
    expect(compute).toContain(
      "AWS = aws_lightsail_container_service.app.private_registry_access[0].ecr_image_puller_role[0].principal_arn",
    );
    expect(compute).toMatch(/Action = \["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"\]/);
  });

  it("creates no deployment in HCL, so a later apply never replaces the deployed image", () => {
    expect(hcl().get("infra/compute.tf")).not.toContain(
      "aws_lightsail_container_service_deployment_version",
    );
  });

  it("gives the deploy role only the scoped deployment action", () => {
    const iam = hcl().get("infra/iam-oidc.tf") ?? "";
    const lightsail = iam.slice(iam.search(/Sid\s+= "LightsailDeploy"/));
    expect(lightsail).toMatch(/Action\s+= \["lightsail:CreateContainerServiceDeployment"\]/);
    expect(iam).not.toMatch(
      /lightsail:(GetContainerServices|GetContainerServiceDeployments|GetContainerImages|PushContainerImage|CreateContainerServiceRegistryLogin)/,
    );
  });

  it("deploys the ECR image with the plan's port open and a public endpoint health-checked on its route", () => {
    const step = deployStep({ containerPort: 3000, healthPath: "/up" });
    expect(step).toContain('APP_PORT: "3000"');
    expect(step).toContain('HEALTH_PATH: "/up"');
    expect(step).toContain(
      `jq -n --arg img "$IMAGE_URI" --arg port "$APP_PORT" '{app: {image: $img, ports: {($port): "HTTP"}}}' > containers.json`,
    );
    expect(step).toContain(
      `jq -n --arg port "$APP_PORT" --arg path "$HEALTH_PATH" '{containerName: "app", containerPort: ($port | tonumber), healthCheck: {path: $path, successCodes: "200-399"}}' > public-endpoint.json`,
    );
    expect(step).toContain("--containers file://containers.json");
    expect(step).toContain("--public-endpoint file://public-endpoint.json");
    expect(step).not.toMatch(/push-container-image|get-container-images|registry-login/);
  });

  it("defaults to port 8080 and /health when the plan's values don't reach the provider", () => {
    const step = deployStep();
    expect(step).toContain('APP_PORT: "8080"');
    expect(step).toContain('HEALTH_PATH: "/health"');
  });

  it("sends the deployment and says where to follow it, without polling", () => {
    const step = deployStep();
    expect(step).toContain(
      "--query 'containerService.[nextDeployment.version, isDisabled]' --output text)",
    );
    expect(step).toMatch(
      /::notice::[\s\S]*Lightsail console[\s\S]*get-container-service-deployments/,
    );
    expect(step).not.toMatch(/sleep|for _ in/);
  });
});

describe("034 Lightsail access is scoped to the app (#87)", () => {
  it("deploys only to the container service tagged with the app and environment", () => {
    const iam = hcl().get("infra/iam-oidc.tf") ?? "";
    const statement = iam.slice(iam.search(/Sid\s+= "LightsailDeploy"/));
    expect(statement).toMatch(
      /Condition = \{\n\s+StringEquals = \{\n\s+"aws:ResourceTag\/App"\s+= var\.app_name\n\s+"aws:ResourceTag\/Environment" = var\.environment\n\s+\}\n\s+\}/,
    );
  });

  it("the ECR repository policy has one statement: the service's puller role may pull", () => {
    const compute = hcl().get("infra/compute.tf") ?? "";
    const start = compute.indexOf('resource "aws_ecr_repository_policy" "lightsail_pull" {');
    expect(start).toBeGreaterThan(-1);
    const block = compute.slice(start, compute.indexOf("\n}\n", start) + 2);
    expect(block.match(/Sid\s+=/g)).toHaveLength(1);
    expect(block.match(/Principal = \{/g)).toHaveLength(1);
    expect(block).toMatch(
      /Principal = \{\n\s+AWS = aws_lightsail_container_service\.app\.private_registry_access\[0\]\.ecr_image_puller_role\[0\]\.principal_arn\n\s+\}/,
    );
    expect([...block.matchAll(/"(ecr:[A-Za-z]+)"/g)].map((m) => m[1])).toEqual([
      "ecr:BatchGetImage",
      "ecr:GetDownloadUrlForLayer",
    ]);
    expect(block).not.toContain("Resource");
  });

  it("no other compute renders the repository policy", () => {
    for (const compute of ["ecs-fargate", "ecs-ec2", "ec2-compose", "lambda-web"]) {
      const designed = designAwsTarget({
        facts: { appKind: "fullstack", languages: ["typescript"], services: [], cronJobs: [] },
        requirements,
        preset: "lean",
      });
      const files = renderAwsHcl({
        appName: "shop",
        environment: "prod",
        infraDir: "infra",
        target: applyAwsOverrides(designed.target, [`compute.service=${compute}`]).target,
        github: { owner: "acme", repo: "shop", environmentName: "prod" },
      });
      expect(files.map((f) => f.content).join("\n"), compute).not.toContain(
        "aws_ecr_repository_policy",
      );
    }
  });

  it("refuses a health route with a GitHub expression, which env: would evaluate", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, not JavaScript.
    expect(() => deployStep({ healthPath: "/${{ secrets.X }}" })).toThrow(/health route/);
  });
});
