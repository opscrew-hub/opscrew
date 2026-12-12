import { randomBytes } from "node:crypto";
import type { FetchLike, ProviderRedactor } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { createAwsCloudFrontOriginHeader } from "./cloudfront-origin";

const REGION = "eu-central-1";
const DISTRIBUTION = "E2EXAMPLE123";
const ALB = "opscrew-shop-prod-1234567890.eu-central-1.elb.amazonaws.com";
const RULE =
  "arn:aws:elasticloadbalancing:eu-central-1:123456789012:listener-rule/app/opscrew-shop-prod/50dc6c495c0c9188/f2f7dc8efc522ab2/9683b2d02a6cabee";
const TARGET_GROUP =
  "arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/app-20261212/73e2d6bc24d8a067";
const PLACEHOLDER = "opscrew-origin-token-not-set";

function redactor(): ProviderRedactor & { literals: string[] } {
  const literals: string[] = [];
  return {
    literals,
    addLiteral(value: string) {
      literals.push(value);
    },
    redact(text: string) {
      return literals.reduce((out, literal) => out.replaceAll(literal, "[REDACTED]"), text);
    },
    redactDeep<T>(value: T): T {
      return value;
    },
  };
}

function distributionConfig(header: string, domain = ALB): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<DistributionConfig xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/"><CallerReference>terraform-1</CallerReference><Aliases><Quantity>1</Quantity><Items><CNAME>shop.example.com</CNAME></Items></Aliases><Origins><Quantity>1</Quantity><Items><Origin><Id>app</Id><DomainName>${domain}</DomainName><OriginPath></OriginPath><CustomHeaders><Quantity>1</Quantity><Items><OriginCustomHeader><HeaderName>X-OpsCrew-Origin-Token</HeaderName><HeaderValue>${header}</HeaderValue></OriginCustomHeader></Items></CustomHeaders><CustomOriginConfig><HTTPPort>80</HTTPPort><HTTPSPort>443</HTTPSPort><OriginProtocolPolicy>https-only</OriginProtocolPolicy></CustomOriginConfig></Origin></Items></Origins><Enabled>true</Enabled></DistributionConfig>`;
}

function describeRules(value: string, action: "forward" | "fixed-response"): string {
  const actionXml =
    action === "forward"
      ? `<member><Type>forward</Type><TargetGroupArn>${TARGET_GROUP}</TargetGroupArn><ForwardConfig><TargetGroups><member><TargetGroupArn>${TARGET_GROUP}</TargetGroupArn></member></TargetGroups></ForwardConfig><Order>1</Order></member>`
      : "<member><Type>fixed-response</Type><FixedResponseConfig><StatusCode>403</StatusCode></FixedResponseConfig><Order>1</Order></member>";
  return `<DescribeRulesResponse><DescribeRulesResult><Rules><member><RuleArn>${RULE}</RuleArn><Priority>1</Priority><Conditions><member><Field>http-header</Field><HttpHeaderConfig><HttpHeaderName>X-OpsCrew-Origin-Token</HttpHeaderName><Values><member>${value}</member></Values></HttpHeaderConfig></member></Conditions><Actions>${actionXml}</Actions></member></Rules></DescribeRulesResult></DescribeRulesResponse>`;
}

/** A fake AWS: one distribution and one load balancer rule, which the write changes. */
function fakeAws(initial: { header: string; rule: string; action: "forward" | "fixed-response" }) {
  const state = { ...initial, etag: "E1", domain: ALB, puts: 0, modifies: 0 };
  const calls: Array<{ method: string; url: string; body: string; ifMatch?: string }> = [];
  const fetch: FetchLike = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = String(init?.body ?? "");
    const method = init?.method ?? "GET";
    calls.push({ method, url: String(url), body, ifMatch: headers["if-match"] });
    if (String(url).startsWith("https://cloudfront.amazonaws.com/2020-05-31/distribution/")) {
      if (method === "GET") {
        return new Response(distributionConfig(state.header, state.domain), {
          status: 200,
          headers: { etag: state.etag },
        });
      }
      if (headers["if-match"] !== state.etag)
        return new Response("PreconditionFailed", { status: 412 });
      state.header = /<HeaderValue>([^<]*)<\/HeaderValue>/.exec(body)?.[1] ?? "";
      state.domain = /<DomainName>([^<]*)<\/DomainName>/.exec(body)?.[1] ?? "";
      state.etag = `E${++state.puts + 1}`;
      return new Response("<Distribution/>", { status: 200, headers: { etag: state.etag } });
    }
    const params = new URLSearchParams(body);
    if (params.get("Action") === "DescribeRules") {
      return new Response(describeRules(state.rule, state.action), { status: 200 });
    }
    if (params.get("Action") === "ModifyRule") {
      state.modifies += 1;
      state.rule = params.get("Conditions.member.1.HttpHeaderConfig.Values.member.1") ?? "";
      state.action =
        params.get("Actions.member.1.Type") === "forward" ? "forward" : "fixed-response";
      return new Response("<ModifyRuleResponse/>", { status: 200 });
    }
    return new Response("unexpected", { status: 500 });
  };
  return { state, calls, fetch };
}

function client(fetch: FetchLike) {
  const red = redactor();
  const origin = createAwsCloudFrontOriginHeader({
    fetch,
    env: { AWS_ACCESS_KEY_ID: "test-key", AWS_SECRET_ACCESS_KEY: "test-secret" },
    redactor: red,
    now: () => new Date("2026-12-12T12:00:00.000Z"),
  });
  return { origin, red };
}

const input = (token: string) => ({
  region: REGION,
  edgeId: DISTRIBUTION,
  originDomain: ALB,
  gate: { id: RULE, forwardTo: TARGET_GROUP },
  token,
});

describe("CloudFront's origin header is written after apply, under the plan's hash (T3413)", () => {
  it("plans the write without the value, then writes the rule and the distribution", async () => {
    const token = randomBytes(32).toString("hex");
    const aws = fakeAws({ header: PLACEHOLDER, rule: PLACEHOLDER, action: "fixed-response" });
    const { origin, red } = client(aws.fetch);

    const plan = await origin.planOriginHeader(input(token));
    expect(plan.action).toBe("update");
    expect(plan.edgeVersion).toBe("E1");
    expect(JSON.stringify(plan)).not.toContain(token);
    expect(plan.summary).toContain("X-OpsCrew-Origin-Token");
    expect(red.literals).toContain(token);

    await expect(
      origin.applyOriginHeader({ plan, token, approvedHash: plan.hash }),
    ).resolves.toEqual({ applied: true });
    expect(aws.state).toMatchObject({ header: token, rule: token, action: "forward", modifies: 1 });
    const modify = new URLSearchParams(aws.calls.find((c) => c.body.includes("ModifyRule"))?.body);
    expect(modify.get("Actions.member.1.TargetGroupArn")).toBe(TARGET_GROUP);
    expect(modify.get("Conditions.member.1.HttpHeaderConfig.HttpHeaderName")).toBe(
      "X-OpsCrew-Origin-Token",
    );
    const put = aws.calls.find((c) => c.method === "PUT");
    expect(put?.ifMatch).toBe("E1");
    expect(put?.body).toContain("<CallerReference>terraform-1</CallerReference>");
    expect(put?.body).toContain("<OriginProtocolPolicy>https-only</OriginProtocolPolicy>");

    const again = await origin.planOriginHeader(input(token));
    expect(again.action).toBe("noop");
    await expect(
      origin.applyOriginHeader({ plan: again, token, approvedHash: again.hash }),
    ).resolves.toEqual({ applied: false });
  });

  it("refuses, changing nothing, without the plan's hash, with another value, or after the distribution changed", async () => {
    const token = randomBytes(32).toString("hex");
    const aws = fakeAws({ header: PLACEHOLDER, rule: PLACEHOLDER, action: "fixed-response" });
    const { origin } = client(aws.fetch);
    const plan = await origin.planOriginHeader(input(token));

    await expect(
      origin.applyOriginHeader({ plan, token, approvedHash: "0".repeat(64) }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    await expect(
      origin.applyOriginHeader({
        plan: { ...plan, edgeId: "E2OTHER" },
        token,
        approvedHash: plan.hash,
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    await expect(
      origin.applyOriginHeader({
        plan,
        token: randomBytes(32).toString("hex"),
        approvedHash: plan.hash,
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });

    aws.state.etag = "E9";
    await expect(
      origin.applyOriginHeader({ plan, token, approvedHash: plan.hash }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(aws.state).toMatchObject({
      header: PLACEHOLDER,
      rule: PLACEHOLDER,
      modifies: 0,
      puts: 0,
    });
  });

  it("writes only the distribution when no load balancer rule gates the origin (T3415's host)", async () => {
    const token = randomBytes(32).toString("hex");
    const host = "ec2-203-0-113-10.eu-central-1.compute.amazonaws.com";
    const aws = fakeAws({ header: PLACEHOLDER, rule: PLACEHOLDER, action: "fixed-response" });
    const { origin } = client(aws.fetch);
    const plan = await origin.planOriginHeader({
      region: REGION,
      edgeId: DISTRIBUTION,
      originDomain: host,
      token,
    });
    await origin.applyOriginHeader({ plan, token, approvedHash: plan.hash });
    expect(aws.state).toMatchObject({ header: token, domain: host, modifies: 0 });
    expect(aws.calls.some((c) => c.body.includes("DescribeRules"))).toBe(false);
  });

  it("keeps the value out of error messages and refuses a value that isn't 32 random bytes", async () => {
    const token = randomBytes(32).toString("hex");
    const failing: FetchLike = async () =>
      new Response(`AccessDenied for ${token}`, { status: 403 });
    const { origin } = client(failing);
    const error = await origin.planOriginHeader(input(token)).catch((e: unknown) => e);
    expect(String((error as Error).message)).not.toContain(token);
    expect(String((error as Error).message)).toContain("[REDACTED]");

    await expect(origin.planOriginHeader(input("not-a-token"))).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    const badGate = { ...input(token), gate: { id: RULE, forwardTo: "not-a-target-group" } };
    await expect(origin.planOriginHeader(badGate)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  });
});
