# Tasks: Feature 034 — AWS Managed-Services Target & Installable Provider Plugins

**Feature:** `034-aws` | **Spec:** [spec.md](spec.md) | **Plan:** [plan.md](plan.md) | **ADR:** [ADR 0040](../../docs/adr/0040-managed-cloud-plugins-and-aws.md)

## Wave 0 — ADR, Spec, Plan & Tasks (Lead)

- [x] **T3400 (lead):** Author `docs/adr/0040-managed-cloud-plugins-and-aws.md`, `specs/034-aws/spec.md`, `plan.md`, and `tasks.md`.

## Wave 1 — Plugin Contract, Installer/Provenance & AWS Plan Schema (Lead)

- [x] **T3401 (lead):** Define `ManagedCloudProviderDefinition`, `ManagedCloudConnector`, `MANAGED_CLOUD_CONTRACT_VERSION = 1`, and plugin manifest types in `packages/contracts/src/managed-provider.ts` (re-exported from `@opscrew/contracts`).
- [x] **T3402 (lead):** Implement official plugin installer, provenance/signature verifier, contract version check, and dynamic loader in `packages/core/src/plugins/` (`installPlugin`, `removePlugin`, `listInstalledPlugins`, `loadManagedProvider`) with full unit tests (tampered integrity, bad provenance, contract mismatch, clean rollback).
- [x] **T3403 (lead):** Add AWS target schema (`AwsTargetSchema`, presets `lean`/`balanced`/`production-ha`, compute choices, per-component decisions with `why`/`alternatives`/`monthlyCostUsd`, `pins`, `guardrails`, `exceptions`, `observability`) in `packages/plan-schema/src/aws.ts` & `enums.ts` & `plan.ts`, cross-field refinements, unit tests, and regenerate `schemas/plan.schema.json`.

## Wave 2 — `@opscrew/provider-aws` Package & AWS SecOps Policies

- [x] **T3404 (lead):** Scaffold `packages/providers/aws/` (`@opscrew/provider-aws`) with AWS pricing catalog & estimator (`src/pricing.ts`), deterministic preset/component Architect mapper (`src/design.ts` covering `ec2-compose`, `lightsail-containers`, `ecs-fargate`, `ecs-ec2`, `lambda-web`, zero-code-rewrite DB mapping, cost-trap avoidance), and `--set` override engine (`src/overrides.ts`) with unit tests.
- [x] **T3405 (lead):** Implement vendored readable AWS HCL renderer (`packages/providers/aws/src/hcl/`: VPC + optional NAT/Gateway Endpoints, IAM GitHub OIDC with immutable-ID `sub` support, compute modules, RDS/Aurora v2, ElastiCache Valkey, S3 + CloudFront OAC, ACM `us-east-1`/regional, optional Route 53, Secrets Manager/SSM shells with zero secret values in state, EventBridge Scheduler, SQS/SNS, CloudWatch Logs + Alarms → SNS) and keyless OIDC GitHub Actions deploy workflow (`src/workflow.ts`) with unit tests.
- [x] **T3406 (lead):** Implement deterministic AWS SecOps static policies in `packages/secops/src/policies/aws.ts` (`aws-iam-least-privilege`, `aws-oidc-strict-sub`, `aws-rds-private`, `aws-storage-encrypted-private`, `aws-no-secret-in-state`, `aws-cloudwatch-retention`) and AWS credential redaction/secret-scanner patterns with comprehensive unit tests.
- [x] **T3407 (lead):** Implement lightweight injectable SigV4 AWS connector in `packages/providers/aws/src/connector.ts` (STS `GetCallerIdentity`, ECS/EC2/Lightsail/Lambda status, CloudWatch Logs/Metrics, RDS/ElastiCache snapshots & restore drills, Secrets Manager / SSM out-of-band secret writes, Pricing API) with fake-fetch unit tests and `AWS_ENDPOINT_URL` (`floci`) support.

## Wave 3 — Core Phase Wiring, CLI, MCP, Companion Plugin & Guide

- [x] **T3408 (lead):** Wire `interview`, `design` (including `--set <component>.<field>=<value>`), and `provision` (HCL render, AWS SecOps gate, hash-bound apply, out-of-band secret population, Cloudflare ACM DNS-01 `proxied = false` records) in `packages/agents/src/` with unit tests.
- [x] **T3409 (lead):** Wire `status`, `logs` (CloudWatch), `verify`, `drift`, `snapshot`/`restore`/restore drills, `rotate`, `advise`, `destroy`, and `retarget --to aws` (`ec2-compose`) in `packages/agents/src/` with unit tests.
- [x] **T3410 (lead):** Add `opscrew plugin list|add|remove` and `design --set` CLI commands in `packages/cli/src/commands/`, expose AWS/plugin support in `packages/mcp-server/src/tools/`, scaffold companion Claude Code plugin `plugin-aws/` in `.claude-plugin/marketplace.json`, and author `docs/guide/aws.md` (linked from `docs/guide/index.md`) with CLI & MCP tests.

## Wave 4 — Real `floci` Emulator Verification, Opus 5.5 Review & Full Gate (Lead)

- [x] **T3411 (lead):** Add real Docker `floci` (`floci/floci`, MIT, port `4566`) OpenTofu `init`/`validate`/`plan`/`apply`/`destroy` integration test (`packages/providers/aws/src/floci.docker.test.ts`, `OPSCREW_DOCKER_TESTS=1`) and run it cleanly with zero leftover containers.
- [x] **T3412 (lead):** Standalone Opus 5.5 high-effort review over `034-aws` (plugin install/provenance, IAM/OIDC least privilege, secret-out-of-state, approvals/plan-hash boundaries), fix all findings, and pass full-repo merge gate (`gate exit 0`).

## Wave 5 — Amazon CloudFront in front of a whole AWS app (roadmap: "in front of a whole AWS app it joins 036's contract")

Added by the lead on 2026-12-12: the roadmap promised this with 034, but no task carried it, so 034 shipped
CloudFront only in front of S3's files (T3404/T3405, `s3-cloudfront-oac`).


**Lead decision (2026-12-12): an AWS component, not an edge-provider package.** The roadmap said
CloudFront "joins 036's contract", but that contract is shaped for an edge in front of a server: a
root render built on server addresses, one API key, and no way to say an edge serves only AWS
targets. Building it as a package would need a contract change, a new registry entry, a lockfile
entry and a second AWS signer. Instead, CloudFront becomes one more choice for the AWS target's
`components.edge`, as Azure Front Door is for Azure. Users get the same feature, and the change
stays inside the AWS provider. The research is R8 in `research.md`.

**Lead decision (2026-12-12, #330's review): a VPC origin, with no shared secret.**
- **What broke:** Terraform's `ignore_changes` doesn't stop a refresh from reading CloudFront's
  custom header and the ALB rule's header value back into state and every later plan. So a
  secret origin header kept in Terraform-managed resources leaks into state, and SecOps then
  blocks every provision.
- **The fix:** T3413 uses a CloudFront VPC origin (`aws_cloudfront_vpc_origin`) to an internal
  ALB in private subnets, which only distributions in the user's account reach. The origin
  header, its write step, the `ManagedCloudConnector` change and T3414 are dropped.
- **If R8 finds a blocker** on official AWS pages: keep a header, but with no custom header on
  the distribution. The ALB rule is created by the connector, and a CloudFront Function reads
  the value from a KeyValueStore key written under the plan's hash. The SecOps test then uses a
  refreshed plan JSON.

- [ ] **T3413** CloudFront in front of a whole AWS app (`Effort: high`)
  - **Owns:**
    - `packages/providers/aws/src/**`: design, HCL, pricing, and the connector call that writes the
      origin header;
    - `packages/plan-schema/src/aws.ts` and its test: one optional pin, `cloudFront: boolean`;
    - `packages/secops/src/policies/aws.ts` and its test;
    - `docs/guide/aws.md`: a CloudFront section;
    - `specs/034-aws/research.md` (R8);
    - added by the lead (2026-12-12), so the header write runs:
      - `packages/contracts/src/managed-provider.ts`: the optional `planOriginHeader` and
        `applyOriginHeader` on `ManagedCloudConnector`;
      - `packages/agents/src/aws/provision.ts` and its test: after apply, generate the value, keep
        it in `generated_values.json` as Bunny.net's is, plan, approve by hash, apply;
      - the generated `packages/plan-schema/schemas/plan.schema.json`;
      - with the VPC origin, the contract fields and the header step come out again;
        `provision.ts` keeps only the DNS and certificate changes.
  - **Reads:** R8, `packages/providers/aws/src/design.ts` (`components.edge`) and `src/hcl/`,
    Azure's Front Door handling in `packages/plan-schema/src/azure.ts`, and Bunny.net's probe
    paths in `packages/edge-providers/bunny/`.
  - **Accept:**
    - **Where it's offered:** design lists `cloudfront-acm` as an alternative under
      `components.edge`, with its price, for compute that has a security group (`ecs-*` behind the
      ALB). It picks it when `pins.cloudFront` is true. On `ec2-compose`, the pin is refused in
      plain words until T3415.
    - **Where it's refused:** for `lightsail` and `lambda-web`, the pin is refused with a plain
      message: there is no security group to hold CloudFront's prefix list. Other providers never
      see the option.
    - **Origin:** the ALB is internal, in private subnets, and reached only through a CloudFront
      VPC origin. Its security group admits only CloudFront's VPC-origin traffic (as R8 states
      it). Turning CloudFront on replaces an internet-facing ALB, and design and the guide say
      so. SecOps fails closed when the ALB is internet-facing behind CloudFront, or when its
      security group is open to `0.0.0.0/0` or `::/0`.
    - **No secret:** no origin header, so nothing secret reaches the plan, state or logs.
    - **Switching a live app** (#330's review): design, provision and the guide say that turning
      CloudFront on replaces the ALB, and that the app is unreachable at its old address until
      DNS points at CloudFront. `--set pins.keepCloudflareDns=…` rebuilds the edge as
      `pins.cloudFront` does.
    - **Route 53 mode:** provision asks the user to create no record that Terraform already
      creates. The ACM validation records go into Route 53 as well.
    - **Messages:** user-facing text never names a task ID.
    - **Certificates:** the viewer certificate is in `us-east-1` and the ALB's in its own region,
      both validated by DNS. Every hostname is covered (with `dns.www`, `www.` too: a SAN, an alias
      and its record). When the two certificates give different
      validation values at the same record name, provision stops with a plain message; it never
      writes one over the other.
    - **DNS:** Route 53 alias A and AAAA records, or a DNS-only CNAME at Cloudflare (flattened at
      the apex).
    - **Rules:** a CloudFront Function on viewer request blocks Bunny.net's probe paths with a 403.
      The default behaviour uses CachingDisabled with AllViewer.
    - **Price:** the cost estimate counts the price per GB, per 10,000 requests and per million
      Function calls, with their free tiers.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-aws --filter=@opscrew/plan-schema --filter=@opscrew/secops`
- [ ] **T3414** ~~Rotate CloudFront's origin header~~: dropped with the VPC origin (lead, 2026-12-12), unless T3413 falls back to the header (`Effort: medium`, after T3413)
  - **Accept:**
    - `opscrew rotate` gains the origin header for an AWS app with CloudFront.
    - The ALB rule (or Caddy) accepts the old and the new value until the distribution sends the
      new one, then drops the old one (R8).
    - The value never reaches logs or state.
  - **Owns:** `packages/providers/aws/src/**`, and the rotate inventory entry in
    `packages/agents/src/rotate/` (report the file first).
- [ ] **T3415** CloudFront in front of an `ec2-compose` app (`Effort: high`, after T3413)
  - **Accept:**
    - Caddy on the instance answers 403 without the origin header.
    - Caddy gets its certificate by DNS-01, because HTTP-01 and TLS-ALPN-01 would reach CloudFront
      instead of the host (R8.2).
    - SecOps' header check passes for it.
    - Design offers `cloudfront-acm` on `ec2-compose`.
  - **Owns:** the Caddyfile and runtime rendering in `packages/iac-templates/src/` that it needs,
    and `packages/providers/aws/src/**` (report the files first).
