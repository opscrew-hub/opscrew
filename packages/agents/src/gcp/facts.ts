/** What Google Cloud calls things and how it behaves (`../clouds`). */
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
};
