/**
 * Whether the cloud's own database takes only connections with TLS, decided when it is designed
 * from the app's driver and never changed silently for one that is there (issue #540, the review of
 * #564).
 */
import type { ManagedCloudAppServices } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { AwsTarget, AzureTarget, GcpTarget, ProjectFacts } from "@opscrew/plan-schema";
import { databaseTakesTls } from "../shared/managed-services";

type CloudTarget = AwsTarget | AzureTarget | GcpTarget;

const WITHOUT =
  "The database also takes connections without TLS, only from the app's private network";

/**
 * `target` with `components.database.config.requireTls`: as the user chose it, as the `deployed`
 * app's database has it (nothing for one that OpsCrew made before it knew the choice), or as the
 * app's driver connects.
 * @param set How a database that OpsCrew made without the choice changes; `undefined` where
 * `--set database.requireTls` does it without a restart.
 * @throws OpsCrewError `INVALID_INPUT` when the choice can't be applied.
 */
export function withDatabaseTls<T extends CloudTarget>(
  target: T,
  input: {
    services: ManagedCloudAppServices;
    facts: Pick<ProjectFacts, "services" | "languages" | "envVars">;
    deployed: CloudTarget | undefined;
    set?: string;
  },
): { target: T; warnings: string[] } {
  const { database } = target.components;
  const engine = input.services.database?.engine;
  if (database === undefined || engine === undefined) return { target, warnings: [] };
  const chosen = database.config.requireTls;
  const before = input.deployed?.components.database;
  const there = before?.service === database.service ? before : undefined;
  const made = there?.config.requireTls;
  if (there !== undefined && made === undefined && chosen !== undefined && input.set) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "OpsCrew can't change database.requireTls of this app's database without a restart, so it changes nothing: an earlier version made the database.",
      { hint: input.set },
    );
  }
  const takes = databaseTakesTls(engine, input.facts);
  const isPublic = target.guardrails.privateDatabase === false;
  if (isPublic && chosen === false) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "A database open to the internet takes only connections with TLS, so database.requireTls can't be false with guardrails.privateDatabase=false.",
      { hint: "Leave one of the two out, then run opscrew design again." },
    );
  }
  const decided = there === undefined ? takes : made;
  const requireTls = chosen ?? (isPublic && decided === false ? true : decided);
  const warnings: string[] = [];
  const cannot = "OpsCrew can't turn TLS on in the way this app connects to its database";
  if (requireTls === false) {
    warnings.push(
      `${WITHOUT}${takes ? "" : `: ${cannot}`}. Once the app uses TLS, \`opscrew design --set database.requireTls=true\` refuses the others.`,
    );
  } else if (
    !takes &&
    // RDS alone lets MySQL connect without TLS where nobody chose it.
    (requireTls === true || engine === "postgres" || input.set === undefined)
  ) {
    warnings.push(
      `The database takes only connections with TLS, and ${cannot}. Turn it on in the app's code${
        isPublic || (requireTls === undefined && input.set !== undefined)
          ? "."
          : ", or let the database take connections without TLS too, with `opscrew design --set database.requireTls=false`."
      }`,
    );
  }
  if (requireTls === undefined) return { target, warnings };
  const config = { ...database.config, requireTls };
  const components = { ...target.components, database: { ...database, config } };
  return { target: { ...target, components }, warnings };
}

/** What the infrastructure's approval says of it; nothing for a database without the choice. */
export function databaseTlsText(target: CloudTarget): string {
  const requireTls = target.components.database?.config.requireTls;
  if (typeof requireTls !== "boolean") return "";
  return requireTls ? " The database takes only connections with TLS." : ` ${WITHOUT}.`;
}
