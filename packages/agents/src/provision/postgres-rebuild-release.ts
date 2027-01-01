import { canonicalJson, OpsCrewError, sha256Hex } from "@opscrew/core";
import { IMAGES, migratedPostgresMounts, runtimeDir, snapshotScript } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, serializeArtifact } from "@opscrew/plan-schema";
import { parseDocument } from "yaml";
import { z } from "zod";
import { planFile } from "../runners/words";
import { PG17_DATA_DIR, withoutTag } from "./postgres-rebuild-host";
import { editableMap, literalString, literalStrings } from "./postgres-rebuild-yaml";

const HASH = z.string().regex(/^[a-f0-9]{64}$/);
const COMMIT = z.string().regex(/^[a-f0-9]{40}$/);

/** Stock and replacement restore programs, using the command GitHub installs on the server. */
export function postgresSnapshotScripts(
  plan: DeployPlan,
  service: string,
  recorded: readonly string[],
) {
  const generations = { ...plan.deployment.postgresDataGenerations };
  delete generations[service];
  const sourcePlan = DeployPlanSchema.parse({
    ...plan,
    deployment: { ...plan.deployment, postgresDataGenerations: generations },
    services: plan.services.map((s) =>
      s.name === service ? { ...s, options: { ...s.options, extensions: recorded } } : s,
    ),
  });
  return {
    sourcePlan,
    source: snapshotScript(sourcePlan).join("\n") + "\n",
    target: snapshotScript(plan).join("\n") + "\n",
  };
}

export interface PostgresRelease {
  service: string;
  rehearsal: string;
  archive: string;
  baseCommit: string;
  compose: { path: string; source: string; target: string; text: string };
  plan: { path: string; target: string; text: string };
  hash: string;
  lines: string[];
}

/** Change just this service's image and data binds. All other services retain their committed settings. */
export function postgresRelease(
  plan: DeployPlan,
  service: string,
  rehearsal: string,
  archive: string,
  baseCommit: string,
  composeText: string,
  workflow?: {
    source: string;
    target: string;
    changed: string[];
    snapshot: { source: string; target: string };
  },
  generationId = rehearsal,
  /** The verified source's image (`sourceImage`). */
  sourceRef: string = IMAGES.postgres.ref,
): PostgresRelease {
  HASH.parse(rehearsal);
  HASH.parse(archive);
  COMMIT.parse(baseCommit);
  const generation = plan.deployment.postgresDataGenerations?.[service];
  if (
    ![rehearsal, `private-${rehearsal}`].includes(generationId) ||
    (generation !== undefined && generation !== generationId)
  )
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The deployment records a different PostgreSQL data generation.",
    );
  const next = DeployPlanSchema.parse({
    ...plan,
    deployment: {
      ...plan.deployment,
      postgresDataGenerations: {
        ...plan.deployment.postgresDataGenerations,
        [service]: generationId,
      },
    },
  });
  const doc = parseDocument(composeText, { uniqueKeys: true });
  const base = ["services", service];
  const root = editableMap(doc.contents);
  const services = editableMap(root?.get("services", true));
  const spec = editableMap(services?.get(service, true));
  const volumes = literalStrings(spec?.get("volumes", true));
  if (
    doc.errors.length ||
    !spec ||
    withoutTag(literalString(spec.get("image", true)) ?? "") !== withoutTag(sourceRef) ||
    (generationId.startsWith("private-") && (spec.has("command") || spec.has("entrypoint"))) ||
    volumes?.length !== 1 ||
    volumes[0] !== `/srv/data/${plan.app.name}/${service}:${PG17_DATA_DIR}`
  ) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The committed database image or volume does not match the verified source. Inspect the deployed Compose file before continuing.",
    );
  }
  doc.setIn([...base, "image"], IMAGES.pgvector.ref);
  doc.setIn(
    [...base, "volumes"],
    doc.createNode(migratedPostgresMounts(plan.app.name, service, generationId)),
  );
  const text = doc.toString({ lineWidth: 0 });
  const original = sha256Hex(composeText);
  const target = sha256Hex(text);
  const planText = serializeArtifact("plan", next);
  const planTarget = sha256Hex(planText);
  const lines = [
    `Pause this environment's deployments on ${plan.cicd.branch} while the old database continues serving the app.`,
    `Stage ${planFile(plan)} and ${runtimeDir(plan)}/compose.yaml from commit ${baseCommit}. The new release uses a verified existing data directory for ${service}.`,
    ...(workflow?.changed.length
      ? [
          `Stage the matching snapshot, restore and deploy commands in ${workflow.changed.join(", ")}.`,
        ]
      : []),
    `The staging approval neither stops production writers nor switches the database. The production cutover requires the committed artifacts and a separate approved plan.`,
  ];
  const hash = sha256Hex(
    canonicalJson({
      kind: "postgres-extension-stage-release",
      version: 1,
      app: plan.app.name,
      branch: plan.cicd.branch,
      rehearsal,
      archive,
      baseCommit,
      original,
      target,
      planTarget,
      workflow,
      lines,
    }),
  );
  return {
    service,
    rehearsal,
    archive,
    baseCommit,
    hash,
    lines,
    compose: { path: `${runtimeDir(plan)}/compose.yaml`, source: original, target, text },
    plan: { path: planFile(plan), target: planTarget, text: planText },
  };
}
