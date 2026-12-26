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
