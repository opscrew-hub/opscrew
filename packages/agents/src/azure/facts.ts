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

  probeRule: () => undefined,
  keepsUnusedCache: true,
  keepsOwnSizes: true,
  singleStopGrace: ({ compute }) => compute === "vm-compose",
  recreatePause: undefined,
  applyStartsStopped: false,
  plannedAccount: () => undefined,

  bucketClient: () => ({}),
  bucketSignInText: undefined,

  dailyBackups: () => true,
  expiresSnapshots: true,
  restoresToATime: true,
  namesSnapshots: true,
  // The burstable sizes.
  takesNone: (size) => size.startsWith("B_"),
  wayBackKept: (kept) =>
    `Azure keeps it for ${kept}, as its daily ones, then deletes it. Backups up to the size of the server's disk cost nothing extra; Azure charges for more by the GB.`,
  closesCopies: false,
  signInEnds: () =>
    "If you gave OpsCrew an access token of Azure's (AZURE_ACCESS_TOKEN), it lasts about an hour.",
  dataTaskHint: (compute, flags) =>
    compute === "container-apps"
      ? undefined
      : `This design on Azure has it only when you ask, for about 22 USD a month: run \`opscrew design --set network.dataSubnetCidr=10.42.14.0/27${flags}\`, then \`opscrew provision${flags}\`, then this command again.`,
};
