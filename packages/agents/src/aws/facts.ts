/** What AWS calls things and how it behaves (`../clouds`). */
import type { CloudFacts } from "../clouds/types";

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

  dailyBackups: (target) => target.provider !== "aws" || target.guardrails.automatedBackups,
  expiresSnapshots: false,
  restoresToATime: false,
  namesSnapshots: true,
  takesNone: () => false,
  wayBackKept: (_, until) =>
    `${until}, and counts as backup storage: AWS charges for that by the GB past what is free with your databases, and OpsCrew has no price for it.`,
  closesCopies: true,
  signInEnds: () =>
    "If you are signed in to AWS for a limited time (AWS_SESSION_TOKEN is set: SSO, or a role), that has to last until the server is deleted.",
  dataTaskHint: () => undefined,
};
