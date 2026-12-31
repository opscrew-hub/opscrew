/** What Google Cloud calls things and how it behaves (`../clouds`). */
import { formatUtc } from "@opscrew/secops";
import { outputText } from "../clouds/outputs";
import { type RepoTrust, repoInWords, repoWithId } from "../clouds/repo-trust";
import type { CloudFacts } from "../clouds/types";

/** The condition on the claims of GitHub's tokens, as the provider package writes it. */
const CONDITION =
  /(?<=")assertion\.repository == '([\w.-]+\/[\w.-]+)'(?: && assertion\.repository_id == '(\d+)')? && assertion\.(?:environment|ref) == '[^'"\\]*'(?=")/g;

const BY_ID: RepoTrust = {
  by: "id",
  inFile: (text) => [...text.matchAll(CONDITION)].map(([, name = "", id]) => repoWithId(name, id)),
  inPlan: (value) =>
    [...JSON.stringify(value ?? null).matchAll(CONDITION)].map(([, name = "", id]) => {
      const repo = repoWithId(name, id);
      return { ...repo, text: repoInWords(repo) };
    }),
};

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
  repoTrust: () => BY_ID,

  bucketClient: ({ googleStorage }, keyed) => {
    const own = keyed ? undefined : googleStorage;
    // As the code says; `--set storage.signsLinks` stands above it, among the plan's choices.
    return { own, allows: { signsLinks: own?.signsLinks === true, s3Key: own === undefined } };
  },
  bucketSignInText: ", with a key for this bucket alone, which OpsCrew writes to Secret Manager",
  bucketSignIn: ({ s3Key }) => (s3Key === true ? "key" : "google"),
  store: "bucket",
  storeConsole: "Google Cloud's console",
  bucket: {
    type: "google_storage_bucket",
    name: "app",
    attribute: "name",
    with: [],
    key: ["google_service_account.files", "google_storage_bucket_iam_member.files_object_user"],
    rights: ["files_object_user", "runtime_object_user"].map((name) => ({
      type: "google_storage_bucket_iam_member",
      name,
      identity: "member",
      right: "role",
    })),
    outputs: (name) => ({ files: { bucket: name } }),
  },
  ownMarks: (app, environment) =>
    `the labels managed-by=opscrew, app=${app.toLowerCase()} and environment=${environment}`,
  readsFilesFromOutside: true,
  leftFilesNote: "",
  filesGoWithStore: false,
  filesGone:
    "They are gone afterwards: OpsCrew can't bring them back. Google Cloud itself keeps what is deleted for a week and bills it (soft delete), unless you changed that.",
  alwaysConnected: false,
  completedName: () => false,
  renamesStore: undefined,

  oldFilesNotes: () => [],
  undoFilesNote: "",

  releaseTask: {
    job: "google_cloud_run_v2_job",
    rights: "The deploy may change and start its job for that, and read what the command wrote.",
    hadBefore: () => undefined,
    charge: () => "",
  },

  // With the load balancer the service takes no visitor at its own address.
  endpoint: ({ alb_ip, app_endpoint }) => outputText(alb_ip) ?? outputText(app_endpoint),
  rootAddress: () => undefined,
  domainProof: { type: "CNAME", output: "acme_validation_records" },
  // Google issues the certificate only once it is asked, and its load balancer takes a while.
  certificateMinutes: 30,
  deploysLeaveStopped: false,
  keylessFilesHint:
    "Have the app's code reach the bucket with an S3 client. Then run `opscrew analyze`, `opscrew design` and `opscrew provision`, which makes a key for it, and deploy: the app then keeps that bucket and its files on the server",

  dailyBackups: () => true,
  expiresSnapshots: false,
  restoresToATime: false,
  restoresServiceToATime: () => false,
  namesSnapshots: false,
  takesNone: () => false,
  wayBackKept: (_, until) =>
    `${until}, and costs about $0.08 a month for each GB, at most the size of the data.`,
  closesCopies: false,
  signInEnds: (endsAt) =>
    `Google Cloud's access token ${endsAt === undefined ? "lasts an hour at most, and OpsCrew couldn't read how long yours still does" : `ends ${formatUtc(endsAt)}`}.`,
  dataTaskHint: () => undefined,
  managedEmail: () => undefined,
};
