/** What Azure calls things and how it behaves (`../clouds`). */
import type { CloudFacts } from "../clouds/types";

export const AZURE_FACTS: CloudFacts = {
  account: "Azure subscription",
  console: "the Azure portal",
  logsConsole: "the Log Analytics workspace in the Azure portal",
  databaseConsole: "the Azure portal (the database's Backup and restore page)",

  // It always stops the copies it no longer needs.
  stopsSpareCopies: () => true,
  webCopies: () => 1,
  logsByPart: ({ compute }) => compute === "vm-compose",
};
