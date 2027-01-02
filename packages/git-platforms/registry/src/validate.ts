import {
  GIT_PLATFORM_CONTRACT_VERSION,
  type GitPlatformDefinition,
  type GitPlatformRuns,
  type GitPlatformWording,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { z } from "zod";

const TokenRuleSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  severity: z.enum(["critical", "high", "medium", "low"]),
  pattern: z.instanceof(RegExp),
  group: z.number().int().positive().optional(),
  description: z.string().min(1),
});

const func = <T>() => z.custom<T>((v) => typeof v === "function");

const WordingSchema = z.object({
  remoteDetail: func<GitPlatformWording["remoteDetail"]>().optional(),
  pipelineAccess: func<GitPlatformWording["pipelineAccess"]>().optional(),
  recoveryKeyAccess: func<GitPlatformWording["recoveryKeyAccess"]>().optional(),
  sharedSecrets: z
    .object({
      environment: z.string().min(1),
      consent: func<NonNullable<GitPlatformWording["sharedSecrets"]>["consent"]>(),
      limit: z.string().min(1),
    })
    .optional(),
  recoveryKeyPlace: func<GitPlatformWording["recoveryKeyPlace"]>().optional(),
  secretsNotice: func<GitPlatformWording["secretsNotice"]>().optional(),
});

const PlanningSchema = z.object({
  hostVariable: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]*$/)
    .optional(),
  externalRegistry: z.enum(["required", "optional"]).optional(),
  ownPool: z.literal(true).optional(),
  registryNote: z.string().min(1).optional(),
  rootPipeline: z.literal(true).optional(),
  promotesNothing: z.literal(true).optional(),
});

const DefinitionSchema = z.object({
  contractVersion: z.literal(GIT_PLATFORM_CONTRACT_VERSION),
  id: z.string().regex(/^[a-z][a-z0-9-]*$/),
  displayName: z.string().min(1),
  defaultHost: z.string().min(1),
  cicdProvider: z.string().regex(/^[a-z][a-z0-9-]*$/),
  sealsRunSecrets: z.literal(true).optional(),
  registryId: z.string().regex(/^[a-z][a-z0-9-]*$/),
  credentials: z.object({
    envVars: z.array(z.string().min(1)).min(1),
    cliCommand: z.string().min(1).optional(),
    tokenRules: z.array(TokenRuleSchema),
  }),
  texts: z.object({
    changeRequestNoun: z.string().min(1),
    pipelineNoun: z.string().min(1),
    remoteFixHint: z.string().min(1),
    tokenFixHint: z.string().min(1),
  }),
  changeRequestText: z.object({
    // Below it, not even the shortest text OpsCrew writes fits.
    maxLength: z.number().int().min(1_000),
    undocumented: z.string().min(1).optional(),
    comments: z.enum(["html", "reference"]),
    folds: z.boolean(),
  }),
  wording: WordingSchema.optional(),
  planning: PlanningSchema.optional(),
  runs: z
    .object({
      wholeRepository: z.literal(true).optional(),
      ownId: func<GitPlatformRuns["ownId"]>(),
    })
    .optional(),
  machines: z.string().min(1).optional(),
  parseRemote: func<GitPlatformDefinition["parseRemote"]>(),
  containerImage: func<GitPlatformDefinition["containerImage"]>(),
  resolveToken: func<GitPlatformDefinition["resolveToken"]>(),
  createConnector: func<GitPlatformDefinition["createConnector"]>(),
});

/** Validates a git platform definition at registry load time (ADR 0039 D3). */
export function validateGitPlatform(definition: GitPlatformDefinition): GitPlatformDefinition {
  const parsed = DefinitionSchema.safeParse(definition);
  if (!parsed.success) {
    throw new OpsCrewError(
      "INTERNAL",
      `Invalid git platform definition "${String((definition as { id?: unknown })?.id ?? "unknown")}": ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  for (const rule of definition.credentials.tokenRules) {
    if (!rule.pattern.flags.includes("g")) {
      throw new OpsCrewError(
        "INTERNAL",
        `Git platform "${definition.id}" token rule "${rule.id}" must use the /g flag.`,
      );
    }
  }
  return definition;
}
