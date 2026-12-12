/**
 * Writes CloudFront's secret origin header after apply, under the approved plan's hash (T3413,
 * research R8.1). Terraform only ever holds a placeholder (`hcl/cloudfront.ts`): the value is set
 * here on the distribution's origin (`GetDistributionConfig`, then `UpdateDistribution` with
 * `If-Match`) and, on ECS, on the load balancer's rule (`ModifyRule`), which then forwards to the
 * app. The plan and its hash carry the value's fingerprint, never the value.
 */
import { createHash } from "node:crypto";
import type {
  ManagedCloudConnector,
  ManagedCloudConnectorDeps,
  ManagedCloudOriginHeaderInput,
  ManagedCloudOriginHeaderPlan,
} from "@opscrew/contracts";
import {
  AwsProviderError,
  callAwsQueryApi,
  endpointFor,
  readAwsCredentials,
  signAwsV4Request,
  xmlBlocks,
  xmlTag,
} from "./connector";
import { AWS_CLOUDFRONT_ORIGIN_HEADER, AWS_CLOUDFRONT_ORIGIN_ID } from "./hcl/cloudfront";

/** The CloudFront API version OpsCrew calls. */
const CLOUDFRONT_API = "2020-05-31";
/** The ELBv2 Query API version. */
const ELBV2_API = "2015-12-01";

const TOKEN = /^[0-9a-f]{64}$/;
const DISTRIBUTION_ID = /^[A-Z0-9]{1,32}$/;
const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const RULE_ARN = /^arn:aws[a-z-]*:elasticloadbalancing:[a-z0-9-]+:\d{12}:listener-rule\/app\/\S+$/;
const TARGET_GROUP_ARN = /^arn:aws[a-z-]*:elasticloadbalancing:[a-z0-9-]+:\d{12}:targetgroup\/\S+$/;

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** The plan's hash: every field the approval binds, in a fixed order. */
function planHash(plan: Omit<ManagedCloudOriginHeaderPlan, "summary" | "hash">): string {
  return sha256Hex(
    JSON.stringify({
      op: "aws-cloudfront-origin-header",
      action: plan.action,
      region: plan.region,
      edgeId: plan.edgeId,
      edgeVersion: plan.edgeVersion,
      originDomain: plan.originDomain,
      gateId: plan.gate?.id ?? null,
      gateForwardTo: plan.gate?.forwardTo ?? null,
      headerName: plan.headerName,
      tokenFingerprint: plan.tokenFingerprint,
    }),
  );
}

/** Refuses a token that isn't 32 random bytes in hex, and keeps it out of every message. */
function checkedToken(deps: ManagedCloudConnectorDeps, token: string): string {
  if (!TOKEN.test(token)) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      "CloudFront's origin header value must be 64 lower-case hexadecimal characters (32 random bytes).",
      { hint: "Let OpsCrew generate the value instead of supplying one." },
    );
  }
  deps.redactor.addLiteral(token, "CLOUDFRONT_ORIGIN_TOKEN");
  return token;
}

/** Refuses outputs that aren't what OpsCrew's HCL writes. */
function checkInput(input: ManagedCloudOriginHeaderInput): void {
  const bad = (what: string) =>
    new AwsProviderError(
      "INVALID_INPUT",
      `The infrastructure's ${what} is not one OpsCrew can write CloudFront's origin header for.`,
      { hint: "Run opscrew provision again so the outputs come from the latest apply." },
    );
  if (!DISTRIBUTION_ID.test(input.edgeId)) throw bad("CloudFront distribution id");
  if (!HOSTNAME.test(input.originDomain)) throw bad("origin address");
  if (input.gate !== undefined && !RULE_ARN.test(input.gate.id)) throw bad("load balancer rule");
  if (input.gate !== undefined && !TARGET_GROUP_ARN.test(input.gate.forwardTo)) {
    throw bad("target group");
  }
}

/** The distribution's `app` origin in its config XML, with where it sits. */
function appOrigin(xml: string): { block: string; start: number } {
  const matches = [...xml.matchAll(/<Origin>([\s\S]*?)<\/Origin>/g)].filter(
    (match) => xmlTag(match[1] ?? "", "Id") === AWS_CLOUDFRONT_ORIGIN_ID,
  );
  const [match] = matches;
  if (matches.length !== 1 || match === undefined) {
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      `The CloudFront distribution has no single origin "${AWS_CLOUDFRONT_ORIGIN_ID}", the one OpsCrew created.`,
      { hint: "Run opscrew provision again; OpsCrew changes only the distribution it created." },
    );
  }
  return { block: match[0], start: match.index };
}

/** The origin's custom headers, name to value. */
function customHeaders(origin: string): Map<string, string> {
  const headers = new Map<string, string>();
  for (const header of xmlBlocks(origin, "OriginCustomHeader")) {
    const name = xmlTag(header, "HeaderName");
    if (name !== undefined) headers.set(name.toLowerCase(), xmlTag(header, "HeaderValue") ?? "");
  }
  return headers;
}

/**
 * Creates the plan and write of CloudFront's origin header: the connector's `planOriginHeader`
 * and `applyOriginHeader`. The gate is the load balancer rule, forwarding to the target group.
 */
export function createAwsCloudFrontOriginHeader(
  deps: ManagedCloudConnectorDeps,
): Required<Pick<ManagedCloudConnector, "planOriginHeader" | "applyOriginHeader">> {
  const now = () => deps.now?.() ?? new Date();

  /** Calls CloudFront's REST API (global, signed for us-east-1). */
  async function cloudFront(
    method: "GET" | "PUT",
    distributionId: string,
    body = "",
    etag?: string,
  ): Promise<{ xml: string; etag: string }> {
    const credentials = readAwsCredentials(deps);
    const url = `${endpointFor(deps, "cloudfront", "us-east-1")}/${CLOUDFRONT_API}/distribution/${distributionId}/config`;
    const extra: Record<string, string> =
      method === "PUT" ? { "content-type": "application/xml", "if-match": etag ?? "" } : {};
    const headers = signAwsV4Request({
      method,
      url,
      service: "cloudfront",
      region: "us-east-1",
      body,
      headers: extra,
      credentials,
      now: now(),
    });
    const res = await deps.fetch(url, { method, headers, ...(method === "PUT" ? { body } : {}) });
    const text = await res.text();
    if (!res.ok) {
      throw new AwsProviderError(
        "PROVIDER_ERROR",
        `AWS CloudFront (${method === "GET" ? "GetDistributionConfig" : "UpdateDistribution"}) returned HTTP ${res.status}: ${deps.redactor.redact(text.slice(0, 200))}`,
      );
    }
    return { xml: text, etag: res.headers.get("etag") ?? "" };
  }

  /** Reads the distribution's config, keeping any header value it holds out of every message. */
  async function readConfig(distributionId: string) {
    const config = await cloudFront("GET", distributionId);
    if (config.etag === "") {
      throw new AwsProviderError(
        "PROVIDER_ERROR",
        "AWS CloudFront returned the distribution's config without its ETag, so OpsCrew can't update it safely.",
      );
    }
    const origin = appOrigin(config.xml);
    for (const value of customHeaders(origin.block).values()) {
      if (value !== "") deps.redactor.addLiteral(value, "CLOUDFRONT_ORIGIN_TOKEN");
    }
    return { ...config, origin };
  }

  /** Whether the load balancer rule (the gate) forwards to the target group only with `token`. */
  async function ruleMatches(input: ManagedCloudOriginHeaderInput): Promise<boolean> {
    if (input.gate === undefined) return true;
    const xml = await callAwsQueryApi(deps, {
      service: "elasticloadbalancing",
      region: input.region,
      params: {
        Action: "DescribeRules",
        Version: ELBV2_API,
        "RuleArns.member.1": input.gate.id,
      },
      now,
    });
    const conditions = xmlBlocks(xml, "Conditions")[0] ?? "";
    const header = xmlBlocks(conditions, "HttpHeaderConfig")[0] ?? "";
    const values = xmlBlocks(header, "member");
    for (const value of values) deps.redactor.addLiteral(value, "CLOUDFRONT_ORIGIN_TOKEN");
    const actions = xmlBlocks(xml, "Actions")[0] ?? "";
    const fields = xmlBlocks(conditions, "Field");
    const types = xmlBlocks(actions, "Type");
    return (
      fields.length === 1 &&
      xmlTag(header, "HttpHeaderName")?.toLowerCase() ===
        AWS_CLOUDFRONT_ORIGIN_HEADER.toLowerCase() &&
      values.length === 1 &&
      values[0] === input.token &&
      types.length === 1 &&
      types[0] === "forward" &&
      xmlTag(actions, "TargetGroupArn") === input.gate.forwardTo
    );
  }

  return {
    /**
     * Reads the distribution (and the load balancer's rule) and plans writing `token`, without the
     * value in the plan or its hash. Read-only.
     */
    async planOriginHeader(
      input: ManagedCloudOriginHeaderInput,
    ): Promise<ManagedCloudOriginHeaderPlan> {
      const token = checkedToken(deps, input.token);
      checkInput(input);
      const config = await readConfig(input.edgeId);
      const sent = customHeaders(config.origin.block).get(
        AWS_CLOUDFRONT_ORIGIN_HEADER.toLowerCase(),
      );
      const domain = xmlTag(config.origin.block, "DomainName");
      const done = sent === token && domain === input.originDomain && (await ruleMatches(input));
      const tokenFingerprint = sha256Hex(token).slice(0, 12);
      const fields = {
        action: done ? ("noop" as const) : ("update" as const),
        region: input.region,
        edgeId: input.edgeId,
        edgeVersion: config.etag,
        originDomain: input.originDomain,
        ...(input.gate === undefined
          ? {}
          : { gate: { id: input.gate.id, forwardTo: input.gate.forwardTo } }),
        headerName: AWS_CLOUDFRONT_ORIGIN_HEADER,
        tokenFingerprint,
      };
      const where =
        input.gate === undefined
          ? `CloudFront distribution ${input.edgeId}`
          : `CloudFront distribution ${input.edgeId} and the load balancer rule that forwards to the app`;
      return {
        ...fields,
        summary: done
          ? `${where} already use the origin header ${AWS_CLOUDFRONT_ORIGIN_HEADER} (fingerprint ${tokenFingerprint}).`
          : `Write the origin header ${AWS_CLOUDFRONT_ORIGIN_HEADER} (fingerprint ${tokenFingerprint}) to ${where}, with the origin at ${input.originDomain}.`,
        hash: planHash(fields),
      };
    },

    /**
     * Writes the planned header once `approvedHash` is the plan's hash and `token` is the value it
     * was planned for: the load balancer's rule first, then the distribution (`If-Match` the
     * planned config). Refuses, changing nothing, when either differs or the distribution changed.
     */
    async applyOriginHeader(input: {
      readonly plan: ManagedCloudOriginHeaderPlan;
      readonly token: string;
      readonly approvedHash: string;
    }): Promise<{ readonly applied: boolean }> {
      const { plan } = input;
      const token = checkedToken(deps, input.token);
      const refused = (message: string) =>
        new AwsProviderError("APPROVAL_REFUSED", `${message} Nothing was changed.`, {
          hint: "Run opscrew provision again and approve the new plan's hash.",
        });
      if (input.approvedHash.toLowerCase() !== plan.hash || planHash(plan) !== plan.hash) {
        throw refused("The approval doesn't match CloudFront's origin header plan.");
      }
      if (sha256Hex(token).slice(0, 12) !== plan.tokenFingerprint) {
        throw refused("CloudFront's origin header value changed after its plan was made.");
      }
      if (plan.action === "noop") return { applied: false };
      checkInput({ ...plan, token });
      const config = await readConfig(plan.edgeId);
      if (config.etag !== plan.edgeVersion) {
        throw refused("The CloudFront distribution changed after its origin header plan was made.");
      }
      if (plan.gate !== undefined) {
        await callAwsQueryApi(deps, {
          service: "elasticloadbalancing",
          region: plan.region,
          params: {
            Action: "ModifyRule",
            Version: ELBV2_API,
            RuleArn: plan.gate.id,
            "Conditions.member.1.Field": "http-header",
            "Conditions.member.1.HttpHeaderConfig.HttpHeaderName": AWS_CLOUDFRONT_ORIGIN_HEADER,
            "Conditions.member.1.HttpHeaderConfig.Values.member.1": token,
            "Actions.member.1.Type": "forward",
            "Actions.member.1.TargetGroupArn": plan.gate.forwardTo,
          },
          now,
        });
      }
      const origin = config.origin.block
        .replace(/<DomainName>[^<]*<\/DomainName>/, `<DomainName>${plan.originDomain}</DomainName>`)
        .replace(
          /<CustomHeaders>[\s\S]*?<\/CustomHeaders>|<CustomHeaders\/>/,
          `<CustomHeaders><Quantity>1</Quantity><Items><OriginCustomHeader><HeaderName>${AWS_CLOUDFRONT_ORIGIN_HEADER}</HeaderName><HeaderValue>${token}</HeaderValue></OriginCustomHeader></Items></CustomHeaders>`,
        );
      const xml =
        config.xml.slice(0, config.origin.start) +
        origin +
        config.xml.slice(config.origin.start + config.origin.block.length);
      await cloudFront("PUT", plan.edgeId, xml, config.etag);
      return { applied: true };
    },
  };
}
