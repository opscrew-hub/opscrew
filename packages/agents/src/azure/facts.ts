/** What Azure calls things and how it behaves (`../clouds`). */
import { formatUtc } from "@opscrew/secops";
import { outputText } from "../clouds/outputs";
import { BY_SUBJECT } from "../clouds/repo-trust";
import type { CloudFacts } from "../clouds/types";

const GROUP = "azurerm_resource_group.app";
const JOB = "azurerm_container_app_job";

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
  repoTrust: () => BY_SUBJECT,

  bucketClient: () => ({}),
  bucketSignInText: undefined,
  bucketSignIn: () => "role",
  store: "storage account",
  storeConsole: "the Azure portal",
  bucket: {
    type: "azurerm_storage_account",
    name: "app",
    attribute: "name",
    with: [GROUP, "azurerm_storage_management_policy.app"],
    container: GROUP,
    rights: [
      { type: "azurerm_role_assignment", name: "runtime_storage_blob", identity: "principal_id" },
    ],
    outputs: (name) => ({ storage_url: `https://${name}.blob.core.windows.net/` }),
  },
  ownMarks: (app, environment) =>
    `the tags managed_by=opscrew, app=${app} and environment=${environment} on its resource group`,
  // Its storage answers only inside the app's own network.
  readsFilesFromOutside: false,
  leftFilesNote:
    " It is reached only from inside a network of its own, which is gone: to copy files out, allow your address under Networking in the Azure portal.",
  filesGoWithStore: true,
  filesGone: "They are gone afterwards: OpsCrew can't bring them back.",
  // It has no such setting: the app always signs in to it.
  alwaysConnected: true,
  completedName: () => false,
  // OpsCrew 0.2.17 gave it a name without the part that is the app's own, and Azure renames none.
  renamesStore: {
    isOld: (name) => !/[0-9a-f]{8}$/.test(name),
    why: "OpsCrew 0.2.17 gave the app's storage account a name that another customer can take, and Azure can't rename one, so this plan makes an empty one under a name of the app's own and deletes",
    keep: "To keep them, copy the files out first (allow your address under Networking in the Azure portal), then approve: every later provision plans the same. Until you approve, the app that runs now goes on with this account.",
  },

  oldFilesNotes: ({ undoes, recent }) => [
    "Azure doesn't say when a file was deleted. So while an old version of it is kept, a file that was deleted before that moment comes back too, one that was deleted before it and made again since gets back what it had first, and one that the app deletes from now on comes back without being counted here.",
    "It keeps no old version of what an app adds or changes in place, in a file that it opened for that (an append or page blob, for logs or disks): what was written in place stays.",
    undoes === undefined
      ? "OpsCrew has no record of a run that began right after that moment, so a file that an earlier run brought back stays. A run's result names the exact moment that undoes it."
      : recent
        ? `This undoes OpsCrew's run that ended on ${formatUtc(undoes)}: the files that it brought back go again, and what a later run brought back stays. A file that the app itself deleted while that run went on, and that the run then brought back, goes too: Azure can't tell it from the others.`
        : `This is the moment before OpsCrew's run that ended on ${formatUtc(undoes)}, but it is longer ago than 7 days, and Azure may no longer say what else was there. So the files that the run brought back stay.`,
  ],
  undoFilesNote:
    " A file that comes back with a content from before its last one then gets the last one, instead of going again.",

  releaseTask: {
    job: JOB,
    rights:
      "The deploy may change and start its job for that, and read the app's logs, to show what it wrote.",
    hadBefore: () => undefined,
    charge: (addsForData) =>
      addsForData("azurerm_container_app_environment") && !addsForData(JOB)
        ? " Its own Container Apps environment, which Azure charges for all month, is in the price above."
        : "",
  },

  // The app's own name there, for which Azure has a certificate from the start.
  endpoint: ({ app_fqdn }) => {
    const name = outputText(app_fqdn);
    return name === undefined ? undefined : `https://${name}`;
  },
  rootAddress: ({ static_ip }) => outputText(static_ip),
  domainProof: { type: "TXT", output: "asuid_validation_records" },
  certificateMinutes: 10,
  // It doesn't document what a change of a stopped one starts.
  deploysLeaveStopped: true,
  keylessFilesHint:
    "Have the app keep its files in an S3-compatible bucket and copy them there. Then run `opscrew analyze` and answer keepExternalServices.s3: true in `opscrew interview`, run `opscrew design` and `opscrew provision`, and deploy",

  dailyBackups: () => true,
  expiresSnapshots: true,
  restoresToATime: true,
  restoresServiceToATime: () => true,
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
  managedEmail: () => undefined,
};
