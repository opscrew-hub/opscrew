import {
  BACKUP_STORAGE_PROVIDERS,
  CLOUD_PROVIDER_CONTRACT_VERSION,
  CLOUD_PROVIDER_DECLARATIONS,
  type CloudProviderDeclaration,
  type CloudProviderDefinition,
  OBJECT_STORAGE_PROVIDERS,
} from "@opscrew/contracts";
import { isRecord, OpsCrewError, zodIssues } from "@opscrew/core";
import {
  CurrencySchema,
  hostPlanProviderIds,
  IsoDateTimeSchema,
  PlainUrlSchema,
  RegionSchema,
} from "@opscrew/plan-schema";
import { z } from "zod";

/** The root variable holding the deploy key's text: a provider with no SSH-key resource uses it. */
const DEPLOY_KEY_TEXT = "var.deploy_ssh_public_key";

/** The shared first-boot setup OpsCrew adds to every server module (ADR 0029, D5). */
const SHARED_CLOUD_INIT = "cloud-init.yaml.tftpl";

/** A function of the contract; only its kind is checked. */
function fn<T>() {
  return z.custom<T>((value) => typeof value === "function", "must be a function");
}

type Definition = CloudProviderDefinition;
type PrivateNetwork = NonNullable<
  NonNullable<Definition["terraform"]["loadBalancerModule"]>["network"]
>;
type AssignedNetwork = NonNullable<
  NonNullable<Definition["terraform"]["loadBalancerModule"]>["assignedNetwork"]
>;
const regex = z.instanceof(RegExp);
const lines = z.array(z.string());

const tokenRule = z.object({
  id: z.string(),
  title: z.string(),
  severity: z.enum(["critical", "high", "medium", "low"]),
  pattern: regex.refine((pattern) => pattern.global, "must be a global regular expression"),
  group: z.number().int().optional(),
  description: z.string(),
  sample: z.string(),
});

/** `ProviderSamples` (ADR 0041 D10): the plain data the shared test fakes read. */
const samples = z.strictObject({
  location: z.string(),
  serverType: z.string(),
  monthly: z.number(),
  pricesIncludeVat: z.boolean(),
  server: z.strictObject({
    id: z.string(),
    status: z.string(),
    nameOnly: z.boolean().optional(),
  }),
  newServer: z.strictObject({ id: z.string(), ipv4: z.string(), ipv6: z.string() }),
  snapshotId: z.string(),
});

const credentials = z
  .object({
    envVars: z.array(z.string()).min(1, "names no environment variable"),
    labels: z.record(z.string(), z.string().min(1)),
    mode: z.enum(["any", "all"]),
    createUrl: z.string(),
    tokenRules: z.array(tokenRule),
    envPrefixes: lines,
    apiPattern: regex,
  })
  .superRefine((value, ctx) => {
    for (const name of value.envVars) {
      if (value.labels[name] === undefined) {
        ctx.addIssue({ code: "custom", path: ["labels"], message: `has no label for ${name}` });
      }
    }
  });

const regions = z
  .object({
    locations: z.record(
      RegionSchema,
      z
        .array(z.string(), {
          error: (issue) => (issue.input === undefined ? "maps no location" : undefined),
        })
        .min(1, "maps no location"),
    ),
    locationNames: z.record(z.string(), z.string()),
    notes: z.partialRecord(RegionSchema, z.string()),
    coordinates: z.record(z.string(), z.tuple([z.number(), z.number()])),
  })
  .superRefine(({ locations, locationNames }, ctx) => {
    for (const location of new Set(Object.values(locations).flat())) {
      if (!Object.hasOwn(locationNames, location)) {
        ctx.addIssue({
          code: "custom",
          path: ["locationNames", location],
          message: `names no location ${location}`,
        });
      }
    }
  });

const price = z.number().nonnegative();

const offering = z.object({
  currency: CurrencySchema,
  billing: z.discriminatedUnion("model", [
    z.object({
      model: z.literal("hourly"),
      counts: z.enum(["started-hour", "minute", "second"]),
      setupFee: z.boolean(),
    }),
    z.object({ model: z.literal("monthly"), setupFee: z.boolean() }),
  ]),
  defaultImage: z.string(),
  backupPercent: z.number(),
  providerBackups: z.boolean(),
  backupsOutliveServer: z.boolean(),
  snapshots: z.discriminatedUnion("kind", [
    z
      .object({ kind: z.literal("per-gb"), perGbMonth: price, perGbHour: price })
      .refine((rate) => rate.perGbHour <= rate.perGbMonth, {
        path: ["perGbHour"],
        message: "must not be more than perGbMonth",
      }),
    z.object({ kind: z.literal("included") }),
  ]),
  serverSnapshotsOutliveServer: z.boolean(),
  deleteProtection: z.boolean(),
  resize: z.boolean(),
  offAfterRefusedResize: z.boolean(),
  removal: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("delete") }),
    z.object({
      kind: z.literal("cancel-at-term-end"),
      minimumTermMonths: z.number().int().positive(),
    }),
    z.object({ kind: z.literal("confirm-by-email") }),
  ]),
  unavailable: regex,
  serverLimit: regex,
  loadBalancer: z
    .object({
      pricesAsOf: z.string().datetime(),
      pricingSource: z
        .string()
        .url()
        .refine((u) => u.startsWith("https://"), "must use https://"),
      monthly: z.record(z.string().min(1), z.number().finite().positive()),
    })
    .optional(),
  volume: z
    .object({
      perGbMonth: z.number().finite().positive(),
      pricesAsOf: IsoDateTimeSchema,
      pricingSource: PlainUrlSchema,
      billing: z.enum(["hourly", "monthly"]),
    })
    .optional(),
});

/** A vendored module beside the server module (load balancer, volume): its folder and files. */
const sideModuleName = z.string().regex(/^[a-z][a-z0-9-]*$/, "must be a lower-case folder name");
const sideModuleFiles = z
  .record(z.string().min(1), z.string().min(1))
  .refine((f) => ["main.tf", "variables.tf", "outputs.tf", "versions.tf"].every((k) => k in f), {
    message: "must contain main.tf, variables.tf, outputs.tf, and versions.tf",
  });

const moduleFiles = z.record(z.string(), z.string()).superRefine((files, ctx) => {
  if (Object.keys(files).length === 0) ctx.addIssue({ code: "custom", message: "has no files" });
  if (Object.hasOwn(files, SHARED_CLOUD_INIT)) {
    ctx.addIssue({
      code: "custom",
      path: [SHARED_CLOUD_INIT],
      message: "must not be in the module, OpsCrew adds its own to every server module",
    });
  }
});

/** The firewall a module describes for its connector to apply (ADR 0029, D8). */
const CONNECTOR_FIREWALL = "terraform_data.firewall";

/** The server a module records when adopted via its connector (ADR 0029, D14). */
const CONNECTOR_SERVER = "terraform_data.server";

/** A resource's opening line in `extraShared.resources`: `resource "<type>" "<name>" {`. */
const RESOURCE_LINE = /^resource "(\w+)" "(\w+)" \{$/;

/**
 * The variables of every server module, and the addresses iac-templates declares in a root that can
 * render a cloud server; a root variable must not clash with one, prefixed or not.
 */
const SERVER_VARIABLES = [
  "location",
  "server_type",
  "image",
  "backups",
  "delete_protection",
  "server_ipv4",
  "server_ipv6",
];

/** A root variable's name (ADR 0029, D11): an HCL identifier. */
const HCL_IDENTIFIER = /^[a-z][a-z0-9_]*$/;

const rootVariable = z.object({ name: z.string(), description: z.string(), fromEnv: z.string() });

const terraform = z.object({
  provider: z.object({ name: z.string(), source: z.string(), version: z.string() }),
  serverResourceType: z.string(),
  firewallResourceType: z.string(),
  connectorFirewall: z.boolean(),
  connectorBackups: z.boolean(),
  connectorRemoval: z.boolean(),
  connectorServerAdoption: z.boolean().optional(),
  builtinOnly: z.boolean().optional(),
  homeCacheFiles: z.array(
    z
      .string()
      .refine(
        (path) =>
          path !== "" && !/^([/\\]|[A-Za-z]:)/.test(path) && !/(^|[/\\])\.\.([/\\]|$)/.test(path),
        "must be a path within the home folder, without ..",
      ),
  ),
  mirroredAttributes: z.record(z.string(), lines),
  lifecycleIgnored: lines,
  module: z.object({ name: z.string(), files: moduleFiles }),
  loadBalancerModule: z
    .object({
      name: sideModuleName,
      files: sideModuleFiles,
      hasIpv6Output: z.boolean().optional(),
      privateNetwork: z
        .object({
          loadBalancerIp: z.string().min(1),
          serverIp: fn<(index: number) => string>(),
          trafficFrom: z.cidrv4().optional(),
        })
        .optional(),
      network: z
        .object({
          name: sideModuleName,
          files: sideModuleFiles,
          range: z.cidrv4(),
          arguments: fn<PrivateNetwork["arguments"]>(),
          serverArguments: fn<NonNullable<PrivateNetwork["serverArguments"]>>().optional(),
          macAddress: fn<NonNullable<PrivateNetwork["macAddress"]>>().optional(),
        })
        .optional(),
      assignedNetwork: z
        .object({
          range: z.cidrv4(),
          serverArguments: z.array(z.tuple([z.string().min(1), z.string().min(1)])).min(1),
          address: fn<AssignedNetwork["address"]>(),
        })
        .optional(),
      hostPrivateIp: z.object({ command: z.string().min(1), from: z.string().min(1) }).optional(),
      serverFirewallArg: z.tuple([z.string().min(1), z.string().min(1)]).optional(),
      arguments: fn<NonNullable<Definition["terraform"]["loadBalancerModule"]>["arguments"]>(),
    })
    .optional(),
  volumeModule: z
    .object({
      name: sideModuleName,
      files: sideModuleFiles,
      arguments: fn<NonNullable<Definition["terraform"]["volumeModule"]>["arguments"]>(),
    })
    .optional(),
  credentialsComment: z.string(),
  deleteProtectionVariable: z.boolean(),
  firstBoot: z.enum(["cloud-init", "script"]).optional(),
  descriptions: z.object({ location: z.string(), serverType: z.string(), backups: z.string() }),
  moduleArguments: fn<Definition["terraform"]["moduleArguments"]>(),
  rootVariables: z.array(rootVariable).optional(),
  importId: fn<NonNullable<Definition["terraform"]["importId"]>>().optional(),
  extraShared: z
    .object({
      resources: lines,
      sshKeyId: z.string(),
      appTag: z.string().optional(),
    })
    .superRefine((shared, ctx) => {
      // iac-templates reads each resource's address from these lines (moved blocks, deletions).
      const addresses: string[] = [];
      for (const line of shared.resources.filter((l) => l.startsWith("resource "))) {
        const match = RESOURCE_LINE.exec(line);
        if (match === null) {
          ctx.addIssue({
            code: "custom",
            path: ["resources"],
            message: `has a resource line OpsCrew can't read: ${line}`,
          });
        } else addresses.push(`${match[1]}.${match[2]}`);
      }
      if (addresses.length === 0) {
        // A provider with no SSH-key resource gives each server the key's text itself (Kamatera's
        // `ssh_pubkey`): no shared resource line at all then, and the key id is that text (#52).
        if (shared.resources.length === 0 && shared.sshKeyId === DEPLOY_KEY_TEXT) return;
        ctx.addIssue({ code: "custom", path: ["resources"], message: "declares no resource" });
      } else if (!addresses.some((address) => shared.sshKeyId.includes(address))) {
        ctx.addIssue({
          code: "custom",
          path: ["sshKeyId"],
          message: "names none of the resources declared",
        });
      }
    }),
});

type Texts = Definition["texts"];

const texts = z.object({
  resizeOffline: z.string().optional(),
  rotate: z.object({ deleteToken: z.string() }),
  interview: z.object({ label: z.string(), hint: z.string() }),
  design: z.object({
    summaryNoun: z.string(),
    titleSuffix: z.string(),
    livePricesVar: z.string().optional(),
    livePricesPublic: z.boolean().optional(),
  }),
  init: z.object({
    fix: z.string(),
    tokenSteps: z.string().min(1).optional(),
    scopeNote: z.string(),
  }),
  runbook: z.object({
    serverLabel: fn<Texts["runbook"]["serverLabel"]>(),
    console: z.string(),
    backupsOnDatabaseCell: z.string(),
    backupsOn: z.string(),
    cloudFirewall: z.string(),
    deletes: fn<Texts["runbook"]["deletes"]>(),
    connectNote: lines,
    snapshotReason: z.string(),
    snapshotFirst: lines,
    noSnapshot: lines,
    deleteProtectionNote: lines,
    whatRemains: fn<Texts["runbook"]["whatRemains"]>(),
    hostKey: z.string(),
  }),
  destroy: z.object({
    console: z.string(),
    snapshotRef: fn<Texts["destroy"]["snapshotRef"]>(),
    snapshotBilling: z.string(),
    snapshotBilled: z.string(),
    lookup: fn<Texts["destroy"]["lookup"]>(),
    tokenHint: fn<Texts["destroy"]["tokenHint"]>(),
    deletedBackups: z.string().optional(),
    keptBackups: z.string().optional(),
    keptBackupsRemaining: z.string().optional(),
    storageConsole: z.string().optional(),
  }),
  secops: z.object({
    noun: z.string(),
    rules: fn<Texts["secops"]["rules"]>(),
    attached: fn<Texts["secops"]["attached"]>(),
    attachedText: z.string(),
    unattachedText: z.string(),
    keylessText: z.string(),
    backupsText: z.string(),
  }),
});

type ObjectStorage = NonNullable<Definition["objectStorage"]>;
type ConsoleKey = Extract<ObjectStorage["key"], { made: "console" }>;

const objectStorage = z
  .object({
    name: z.string().min(1),
    regionAt: fn<ObjectStorage["regionAt"]>(),
    regions: lines.min(1).optional(),
    regionDescription: fn<ObjectStorage["regionDescription"]>(),
    endpoint: fn<NonNullable<ObjectStorage["endpoint"]>>().optional(),
    signing: z.object({ region: z.string().min(1), note: z.string().min(1) }).optional(),
    rclone: z.object({
      provider: z.string().min(1),
      moveProvider: z.string().min(1).optional(),
    }),
    key: z.discriminatedUnion("made", [
      z.object({
        made: z.literal("console"),
        steps: fn<ConsoleKey["steps"]>(),
        place: z.string().min(1),
      }),
      z.object({
        made: z.literal("ordered"),
        sizeGb: z.number().positive(),
        transfer: z.string().min(1),
        panel: z.string().min(1),
      }),
    ]),
    backups: z.object({ expires: z.boolean(), regionHelp: z.string().min(1) }).optional(),
    monthlyPrice: fn<ObjectStorage["monthlyPrice"]>(),
    offeredWhere: z.string().min(1),
    egressText: fn<NonNullable<ObjectStorage["egressText"]>>().optional(),
  })
  .superRefine((storage, ctx) => {
    const refuse = (field: string, message: string) =>
      ctx.addIssue({ code: "custom", path: [field], message });
    const console = storage.key.made === "console";
    if (console && storage.endpoint === undefined) {
      refuse("endpoint", "is required with a key the user makes: only an order's answer has one");
    }
    if (storage.endpoint === undefined && storage.signing === undefined) {
      refuse("signing", "is required without an endpoint, whose region is no S3 region");
    }
    if (console !== (storage.egressText !== undefined)) {
      refuse("egressText", "is needed exactly with a key the user makes: only such a bucket moves");
    }
  });

/** The declarations a definition is read against: the generated list's (ADR 0041). */
type Declarations = readonly CloudProviderDeclaration<RegExp>[];

/** The ids whose declaration has `objectStorage`, and those whose bucket may hold copies. */
interface StorageLists {
  all: readonly string[];
  backups: readonly string[];
}

/**
 * The contract's shape. Typed against `CloudProviderDefinition`, so a required field the contract
 * gains and this schema lacks fails the typecheck.
 */
const definitionSchema: z.ZodType<Definition> = z.object({
  contractVersion: z.literal(CLOUD_PROVIDER_CONTRACT_VERSION, {
    error: `must be ${CLOUD_PROVIDER_CONTRACT_VERSION}, the contract version this OpsCrew reads`,
  }),
  id: z.string().min(1),
  displayName: z.string(),
  name: z.string(),
  serverNoun: z.string(),
  sizeNoun: z.string(),
  consoleUrl: z.string(),
  accountUrl: z.string(),
  signupUrl: PlainUrlSchema.optional(),
  pricingUrl: PlainUrlSchema.optional(),
  credentials,
  connector: fn<Definition["connector"]>(),
  serverPool: fn<NonNullable<Definition["serverPool"]>>().optional(),
  regions,
  offering,
  terraform,
  texts,
  objectStorage: objectStorage.optional(),
  samples,
});

/** {@link definitionSchema} with the checks across its parts and against its declaration. */
function checkedSchema(declarations: Declarations, storage: StorageLists) {
  return definitionSchema.superRefine((definition, ctx) => {
    const declared = declarations.find(({ id }) => id === definition.id);
    if (hostPlanProviderIds(declarations).has(definition.id)) {
      checkHostPlan(definition, ctx);
      if (Object.keys(definition.regions.coordinates).length > 0) {
        checkCoordinates(definition, ctx);
      }
    } else checkCoordinates(definition, ctx);
    const {
      connectorFirewall,
      firewallResourceType,
      connectorServerAdoption,
      serverResourceType,
      connectorRemoval,
    } = definition.terraform;
    if (connectorFirewall && firewallResourceType !== CONNECTOR_FIREWALL) {
      ctx.addIssue({
        code: "custom",
        path: ["terraform", "firewallResourceType"],
        message: `must be ${CONNECTOR_FIREWALL} with connectorFirewall`,
      });
    }
    if (connectorServerAdoption === true && serverResourceType !== CONNECTOR_SERVER) {
      ctx.addIssue({
        code: "custom",
        path: ["terraform", "serverResourceType"],
        message: `must be ${CONNECTOR_SERVER} with connectorServerAdoption`,
      });
    }
    if (connectorServerAdoption === true && !connectorRemoval) {
      ctx.addIssue({
        code: "custom",
        path: ["terraform", "connectorRemoval"],
        message: "must be true with connectorServerAdoption",
      });
    }
    if (definition.offering.resize !== (definition.texts.resizeOffline !== undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["texts", "resizeOffline"],
        message: "is needed exactly when offering.resize is true",
      });
    }
    checkRootVariables(definition, ctx);
    checkDeclaration(definition, declared, ctx);
    if (declared !== undefined) checkObjectStorage(definition, storage, ctx);
  });
}

/** Coordinates for every location the regions map to, for the delay estimates. */
function checkCoordinates({ regions }: Definition, ctx: z.RefinementCtx): void {
  for (const location of new Set(Object.values(regions.locations).flat())) {
    if (!Object.hasOwn(regions.coordinates, location)) {
      ctx.addIssue({
        code: "custom",
        path: ["regions", "coordinates", location],
        message: `has no coordinates for ${location}`,
      });
    }
  }
}

/**
 * A provider whose servers are set up by host plans (ADR 0029, D15): Terraform deletes its
 * servers, no first boot is handed to them, and its module creates them with a real provider. Its
 * locations need no coordinates: OpsCrew doesn't know where its servers are, as for a server the
 * user owns. One whose servers are ordered in its portal and adopted (D14) is the exception to the
 * first and the last: the plan never deletes such a server (its connector releases it) and its
 * module only records it in built-in resources.
 */
function checkHostPlan({ terraform }: Definition, ctx: z.RefinementCtx): void {
  const refuse = (field: string, problem: string) =>
    ctx.addIssue({
      code: "custom",
      path: ["terraform", field],
      message: `${problem} with serverSetup host-plan`,
    });
  const adopted = terraform.connectorServerAdoption === true;
  if (terraform.connectorRemoval && !adopted) {
    refuse("connectorRemoval", "must be false (unless connectorServerAdoption)");
  }
  if (terraform.firstBoot !== undefined) refuse("firstBoot", "must be absent");
  if (terraform.builtinOnly === true && !adopted) {
    refuse("builtinOnly", "must not be true (unless connectorServerAdoption)");
  }
}

/**
 * The fields a definition takes from its declaration (ADR 0041 D1, D8) equal the generated list's
 * copy of it, and the list declares the definition at all.
 */
function checkDeclaration(
  definition: Definition,
  declared: CloudProviderDeclaration<RegExp> | undefined,
  ctx: z.RefinementCtx,
): void {
  if (declared === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["id"],
      message:
        "has no declaration in the generated list; add the package's declaration.json and run `pnpm gen:providers`",
    });
    return;
  }
  const shared = [
    [["offering", "defaultImage"], definition.offering.defaultImage, declared.defaultImage],
    [
      ["credentials", "envPrefixes"],
      definition.credentials.envPrefixes,
      declared.credentials.envPrefixes,
    ],
  ] as const;
  for (const [path, value, expected] of shared) {
    if (JSON.stringify(value) !== JSON.stringify(expected)) {
      ctx.addIssue({
        code: "custom",
        path: [...path],
        message: `must be ${JSON.stringify(expected)}, as its declaration says`,
      });
    }
  }
  checkParity("loadBalancer", declared.loadBalancer !== undefined, ctx, [
    [["terraform", "loadBalancerModule"], definition.terraform.loadBalancerModule],
    [["offering", "loadBalancer"], definition.offering.loadBalancer],
  ]);
  checkPrivateNetwork(declared, definition, ctx);
  checkParity("volume", declared.volume !== undefined, ctx, [
    [["terraform", "volumeModule"], definition.terraform.volumeModule],
    [["offering", "volume"], definition.offering.volume],
  ]);
  if (declared.loadBalancer !== undefined && definition.offering.loadBalancer !== undefined) {
    const monthly = definition.offering.loadBalancer.monthly;
    for (const size of declared.loadBalancer.sizes) {
      if (!Object.hasOwn(monthly, size)) {
        ctx.addIssue({
          code: "custom",
          path: ["offering", "loadBalancer", "monthly", size],
          message: `has no monthly price for declared load balancer size "${size}"`,
        });
      }
    }
    for (const size of Object.keys(monthly)) {
      if (!declared.loadBalancer.sizes.includes(size)) {
        ctx.addIssue({
          code: "custom",
          path: ["offering", "loadBalancer", "monthly", size],
          message: `prices undeclared load balancer size "${size}"`,
        });
      }
    }
  }
  checkParity("controllerToken", declared.controllerToken !== undefined, ctx, [
    [["serverPool"], definition.serverPool],
  ]);
  if (declared.controllerToken !== undefined) {
    if (definition.offering.billing.model !== "hourly" || definition.offering.billing.setupFee) {
      ctx.addIssue({
        code: "custom",
        path: ["offering", "billing"],
        message: "controllerToken requires hourly billing with setupFee: false (ADR 0042 D3)",
      });
    }
    if (definition.offering.removal.kind !== "delete") {
      ctx.addIssue({
        code: "custom",
        path: ["offering", "removal"],
        message:
          'controllerToken requires immediate deletion (removal.kind: "delete", ADR 0042 D3)',
      });
    }
  }
}

/**
 * A capability's definition fields are present exactly when `declaration.json` declares it (the
 * load balancer, ADR 0029 D16's volume).
 */
function checkParity(
  capability: string,
  declared: boolean,
  ctx: z.RefinementCtx,
  fields: readonly (readonly [path: readonly string[], value: unknown])[],
): void {
  for (const [path, value] of fields) {
    if (declared === (value !== undefined)) continue;
    ctx.addIssue({
      code: "custom",
      path: [...path],
      message: declared
        ? `is required when declaration.json declares ${capability}`
        : `requires declaration.json to declare ${capability}`,
    });
  }
}

/**
 * The private network behind a provider's balancer against how its declaration says servers join
 * it (126, D12): a step of OpsCrew's own (a restart, an interface to configure) needs the network
 * as a module of its own, and a host plan needs the interface's MAC address. Where the provider
 * hands the addresses out itself there is no network to make, and no address to set up. A server
 * whose address OpsCrew didn't choose has to find it itself.
 */
function checkPrivateNetwork(
  { loadBalancer }: CloudProviderDeclaration,
  { terraform: { loadBalancerModule } }: Definition,
  ctx: z.RefinementCtx,
): void {
  if (loadBalancer === undefined || loadBalancerModule === undefined) return;
  const { join } = loadBalancer;
  const { network, privateNetwork, assignedNetwork, hostPrivateIp } = loadBalancerModule;
  const path = ["terraform", "loadBalancerModule"];
  const issue = (field: readonly string[], message: string) =>
    ctx.addIssue({ code: "custom", path: [...path, ...field], message });
  const hostPlan = join.interface === "host-plan";
  if ((privateNetwork === undefined) !== (hostPrivateIp !== undefined)) {
    issue(
      ["hostPrivateIp"],
      privateNetwork === undefined
        ? "is required without privateNetwork: a server has to find its own private address"
        : "goes only without privateNetwork, which already says each server's address",
    );
  }
  if (assignedNetwork !== undefined) {
    if (privateNetwork !== undefined || network !== undefined) {
      issue(["assignedNetwork"], "goes only without privateNetwork and network");
    }
    if (hostPlan) {
      issue(
        ["assignedNetwork"],
        "can't go with declaration.json's join.interface \"host-plan\": OpsCrew has no address to set up",
      );
    }
    return;
  }
  if (network === undefined) {
    if (join.restart !== "none" || hostPlan) {
      issue(
        ["network"],
        "is required when declaration.json says that joining restarts a server or takes a host plan",
      );
    }
    return;
  }
  if (privateNetwork === undefined) {
    issue(
      ["privateNetwork"],
      "is required with network, whose servers get their addresses from it",
    );
  }
  if (hostPlan !== (network.macAddress !== undefined)) {
    issue(
      ["network", "macAddress"],
      hostPlan
        ? 'is required when declaration.json says join.interface "host-plan"'
        : 'requires declaration.json to say join.interface "host-plan"',
    );
  }
}

/** `objectStorage` against the generated lists, which hold what `declaration.json` says of it. */
function checkObjectStorage(
  { id, objectStorage, texts }: Definition,
  { all, backups }: StorageLists,
  ctx: z.RefinementCtx,
): void {
  checkParity("objectStorage", all.includes(id), ctx, [[["objectStorage"], objectStorage]]);
  if (objectStorage === undefined || !all.includes(id)) return;
  checkParity("objectStorage.backups", backups.includes(id), ctx, [
    [["objectStorage", "backups"], objectStorage.backups],
  ]);
  if (texts.destroy.storageConsole === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["texts", "destroy", "storageConsole"],
      message: "is required with objectStorage: it names where a bucket is deleted by hand",
    });
  }
}

/**
 * Each root variable (ADR 0029, D11): an HCL identifier clashing with no server variable, declared
 * once, read from one of the provider's credential variables, and described.
 */
function checkRootVariables(definition: Definition, ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const [index, variable] of (definition.terraform.rootVariables ?? []).entries()) {
    const { name, description, fromEnv } = variable;
    const issue = (field: string, problem: string) =>
      ctx.addIssue({
        code: "custom",
        path: ["terraform", "rootVariables", index, field],
        message: `"${name}" ${problem}`,
      });
    if (!HCL_IDENTIFIER.test(name)) {
      issue("name", `must be an HCL identifier (${HCL_IDENTIFIER.source})`);
    }
    const server = SERVER_VARIABLES.find((v) => name === v || name.endsWith(`_${v}`));
    if (server !== undefined) issue("name", `collides with the server variable ${server}`);
    if (seen.has(name)) issue("name", "is declared twice");
    seen.add(name);
    if (!definition.credentials.envVars.includes(fromEnv)) {
      issue("fromEnv", `reads ${fromEnv}, which is not one of credentials.envVars`);
    }
    if (description.trim() === "") issue("description", "has no description");
  }
}

/**
 * Checks a cloud provider definition against the contract (ADR 0029), its declaration in
 * `declarations` and the lists of object `storage` (the generated ones; a test passes its own), and
 * returns it unchanged. Throws an `INTERNAL` error naming the provider's id and the parts that fail.
 */
export function validateCloudProvider(
  candidate: unknown,
  declarations: Declarations = CLOUD_PROVIDER_DECLARATIONS,
  storage: StorageLists = { all: OBJECT_STORAGE_PROVIDERS, backups: BACKUP_STORAGE_PROVIDERS },
): CloudProviderDefinition {
  const parsed = checkedSchema(declarations, storage).safeParse(candidate);
  if (parsed.success) return candidate as CloudProviderDefinition;
  const id = isRecord(candidate) && typeof candidate.id === "string" ? candidate.id : undefined;
  const which =
    id === undefined
      ? "A cloud provider definition without an id"
      : `The cloud provider definition "${id}"`;
  throw new OpsCrewError("INTERNAL", `${which} is not valid: ${zodIssues(parsed.error)}.`, {
    hint: "This is a bug in OpsCrew; please report it.",
  });
}
