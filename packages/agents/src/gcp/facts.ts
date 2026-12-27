/** What Google Cloud calls things and how it behaves (`../clouds`). */
import { formatUtc } from "@opscrew/secops";
import type { CloudFacts } from "../clouds/types";

export const GCP_FACTS: CloudFacts = {
  account: "Google Cloud project",
  console: "the Google Cloud console",
  logsConsole: "Logs Explorer in the Google Cloud console",
  databaseConsole: "the Google Cloud console (Cloud SQL, the instance's Backups page)",

  // It always stops the copies it no longer needs.
  stopsSpareCopies: () => true,
  webCopies: () => 1,
  logsByPart: () => false,

  probeRule: () => undefined,
  keepsUnusedCache: true,
  keepsOwnSizes: false,
  singleStopGrace: ({ compute }) => compute === "compute-engine",
  // Its server has no proxy that holds requests.
  recreatePause: "Visitors get an error for that moment.",
  applyStartsStopped: true,
  plannedAccount: (target) =>
    target.provider === "gcp" ? target.pins.projectId || undefined : undefined,

  bucketClient: ({ googleStorage }, keyed) => {
    const own = keyed ? undefined : googleStorage;
    // As the code says; `--set storage.signsLinks` stands above it, among the plan's choices.
    return { own, allows: { signsLinks: own?.signsLinks === true, s3Key: own === undefined } };
  },
  bucketSignInText: ", with a key for this bucket alone, which OpsCrew writes to Secret Manager",

  dailyBackups: () => true,
  expiresSnapshots: false,
  restoresToATime: false,
  namesSnapshots: false,
  takesNone: () => false,
  wayBackKept: (_, until) =>
    `${until}, and costs about $0.08 a month for each GB, at most the size of the data.`,
  closesCopies: false,
  signInEnds: (endsAt) =>
    `Google Cloud's access token ${endsAt === undefined ? "lasts an hour at most, and OpsCrew couldn't read how long yours still does" : `ends ${formatUtc(endsAt)}`}.`,
  dataTaskHint: () => undefined,
};
