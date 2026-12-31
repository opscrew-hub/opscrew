/** What AWS calls things and how it behaves (`../clouds`). */
import {
  AWS_CLOUDFRONT_EDGE_SERVICE,
  isAwsAuroraDatabaseService,
  isAwsMongoDbAtlasService,
  isAwsSesEmailService,
} from "@opscrew/plan-schema";
import { outputText } from "../clouds/outputs";
import { BY_SUBJECT } from "../clouds/repo-trust";
import type { CloudFacts } from "../clouds/types";

const DEPLOY_ROLE = "aws_iam_role_policy.github_deploy_least_privilege";

/** Whether an earlier plan gave the deploy the rights to run a release command. */
function hadReleaseTask(planJson: unknown): boolean | undefined {
  const { resource_changes: all } = (planJson ?? {}) as { resource_changes?: unknown };
  const role = (Array.isArray(all) ? all : []).find((one) => one?.address === DEPLOY_ROLE);
  const change = role?.change as { actions?: unknown[]; before?: { policy?: unknown } } | undefined;
  if (change === undefined || change.actions?.includes("no-op")) return undefined;
  return String(change.before?.policy).includes("StartReleaseCommand");
}

export const AWS_FACTS: CloudFacts = {
  account: "AWS account",
  console: "the AWS console",
  logsConsole: "CloudWatch Logs in the AWS console",
  databaseConsole: "the RDS console on AWS (Snapshots)",

  stopsSpareCopies: ({ allowScaleInRemoval }) => allowScaleInRemoval === true,
  webCopies: ({ components, compute }) => {
    const { desiredCount, minCopies } = components.compute?.config ?? {};
    if (typeof desiredCount === "number") return desiredCount;
    if (typeof minCopies === "number") return minCopies;
    // As many as its instances, which are two unless the plan says otherwise.
    return compute === "ecs-ec2" ? 2 : 1;
  },
  logsByPart: () => false,

  probeRule: ({ components }) => components.edge?.service === AWS_CLOUDFRONT_EDGE_SERVICE,
  // OpsCrew 0.2.17 planned a cache there and never made it.
  keepsUnusedCache: false,
  keepsOwnSizes: false,
  singleStopGrace: () => false,
  recreatePause: undefined,
  applyStartsStopped: true,
  plannedAccount: () => undefined,
  repoTrust: ({ compute }) => (compute === "ec2-compose" ? undefined : BY_SUBJECT),

  bucketClient: () => ({}),
  bucketSignInText: ", which the app signs in to as itself, so there is no key",
  bucketSignIn: () => "role",
  store: "bucket",
  storeConsole: "AWS's console",
  bucket: {
    type: "aws_s3_bucket",
    name: "uploads",
    attribute: "bucket",
    with: [
      "aws_s3_bucket_cors_configuration.uploads",
      "aws_s3_bucket_lifecycle_configuration.uploads",
      "aws_s3_bucket_policy.uploads",
      "aws_s3_bucket_public_access_block.uploads",
      "aws_s3_bucket_server_side_encryption_configuration.uploads",
      "aws_s3_bucket_versioning.uploads",
    ],
    rights: [{ type: "aws_iam_role_policy", name: "app_files", identity: "role", right: "name" }],
    outputs: (name) => ({ uploads_bucket_name: name }),
  },
  ownMarks: (app, environment) =>
    `the tags ManagedBy=opscrew, App=${app} and Environment=${environment}`,
  readsFilesFromOutside: true,
  leftFilesNote: "",
  filesGoWithStore: false,
  filesGone: "They are gone for good afterwards: neither OpsCrew nor AWS can bring them back.",
  alwaysConnected: false,
  // S3 completed the name of an earlier OpsCrew's bucket.
  completedName: ({ components }) => components.storage?.config.ownName !== true,
  renamesStore: undefined,

  oldFilesNotes: () => [],
  undoFilesNote: "",

  releaseTask: {
    // The deploy gets rights to start a task of its own.
    job: undefined,
    rights:
      "The deploy may start tasks of it for that, look at and stop any task of the app's cluster, and read what the command wrote.",
    hadBefore: hadReleaseTask,
    charge: () => "",
  },

  endpoint: ({ app_endpoint }) => outputText(app_endpoint),
  rootAddress: () => undefined,
  domainProof: { type: "CNAME", output: "acm_validation_records" },
  certificateMinutes: 10,
  deploysLeaveStopped: false,
  keylessFilesHint: undefined,

  dailyBackups: (target) => target.provider !== "aws" || target.guardrails.automatedBackups,
  expiresSnapshots: false,
  restoresToATime: false,
  restoresServiceToATime: (service) =>
    isAwsAuroraDatabaseService(service) || isAwsMongoDbAtlasService(service),
  namesSnapshots: true,
  takesNone: () => false,
  wayBackKept: (_, until) =>
    `${until}, and counts as backup storage: AWS charges for that by the GB past what is free with your databases, and OpsCrew has no price for it.`,
  closesCopies: true,
  signInEnds: () =>
    "If you are signed in to AWS for a limited time (AWS_SESSION_TOKEN is set: SSO, or a role), that has to last until the server is deleted.",
  dataTaskHint: () => undefined,
  managedEmail: (target) => {
    if (target.provider !== "aws") return undefined;
    const service = target.components.email?.service;
    if (service === undefined || !isAwsSesEmailService(service)) return undefined;
    const api = service === "ses-api";
    return {
      service,
      displayName: "Amazon SES",
      mode: api ? "api" : "smtp",
      envNames: api
        ? ["SES_REGION", "MAIL_FROM"]
        : ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "MAIL_FROM"],
      autoRotates: api,
    };
  },
};
