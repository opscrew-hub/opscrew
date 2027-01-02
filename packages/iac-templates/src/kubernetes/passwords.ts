/**
 * New passwords for the databases in the namespace (feature 125, D6). Nothing runs in a database's own
 * Pod, which would need a right OpsCrew doesn't ask for: a Job with the database's image changes them
 * over the network, from a Secret only it reads and that is deleted after it.
 */
import type { DeployPlan, PlanService } from "@opscrew/plan-schema";
import { secretVariables } from "../catalog";
import {
  databaseImageOf,
  type KubernetesDatabaseImages,
  k8sDatabaseSecret,
  kubernetesDatabaseFacts,
} from "./databases";
import { k8sDatabaseName, k8sWorkloadName, sanitizeK8sName } from "./names";
import { tmpOf } from "./snapshots";
import {
  commonLabels,
  containerResources,
  containerSecurityContext,
  type K8sObject,
  kubernetesTarget,
  podSecurityContext,
  selectorLabels,
  shellCommand,
  waitForDatabases,
} from "./workloads";

/** The change is one short transaction; the rest is the time a node needs to get the image. */
const PASSWORDS_MINUTES = 10;

/** The name of the Job that changes the databases' passwords, and of the Secret only it reads. */
export const k8sPasswordsName = (plan: DeployPlan): string =>
  k8sWorkloadName(plan.app.name, "passwords");

/** A key of the one-time Secret: whose variable it is, and whether the database has it or gets it. */
const keyOf = (service: PlanService, variable: string, side: "FROM" | "TO") =>
  `${service.name}.${side}_${variable}`;

/** A database whose passwords change, with its generated secrets before and after, by name. */
export interface DatabasePasswords {
  service: PlanService;
  from: Readonly<Record<string, string>>;
  to: Readonly<Record<string, string>>;
}

/** The Secret {@link renderPasswordsJob}'s Job reads: both passwords of every login it changes. */
export function k8sPasswordsSecret(
  plan: DeployPlan,
  databases: readonly DatabasePasswords[],
): { name: string; values: Record<string, string> } {
  const values: Record<string, string> = {};
  for (const { service, from, to } of databases) {
    for (const [side, secrets] of [["FROM", from] as const, ["TO", to] as const]) {
      const held = k8sDatabaseSecret(plan, service, secrets).values;
      for (const [name, value] of Object.entries(held)) values[keyOf(service, name, side)] = value;
    }
  }
  return { name: k8sPasswordsName(plan), values };
}

/** The Job that gives each of `services` its new passwords, in the image it runs (`images`). */
export function renderPasswordsJob(
  plan: DeployPlan,
  services: readonly PlanService[],
  images: KubernetesDatabaseImages = {},
): K8sObject {
  const name = k8sPasswordsName(plan);
  const arch = services
    .map((service) => kubernetesDatabaseFacts(service).onlyOn?.(service))
    .find((only) => only !== undefined);
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: {
      name,
      namespace: kubernetesTarget(plan).namespace,
      labels: commonLabels(plan, "passwords"),
    },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: PASSWORDS_MINUTES * 60,
      ttlSecondsAfterFinished: 86400,
      template: {
        metadata: {
          labels: { ...commonLabels(plan, "passwords"), ...selectorLabels(plan, "passwords") },
        },
        spec: {
          restartPolicy: "Never",
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          securityContext: podSecurityContext(),
          ...(arch === undefined ? {} : { nodeSelector: { "kubernetes.io/arch": arch } }),
          ...waitForDatabases(plan),
          containers: services.map((service) => {
            const { passwords, user, clientMemoryMb } = kubernetesDatabaseFacts(service);
            const variables = secretVariables(plan, service).map(({ variable }) => variable);
            return {
              name: `passwords-${sanitizeK8sName(service.name)}`,
              image: databaseImageOf(service, images),
              command: shellCommand(passwords(k8sDatabaseName(plan, service), variables)),
              env: variables.flatMap((variable) =>
                (["FROM", "TO"] as const).map((side) => ({
                  name: `${side}_${variable}`,
                  valueFrom: { secretKeyRef: { name, key: keyOf(service, variable, side) } },
                })),
              ),
              resources: containerResources(clientMemoryMb),
              securityContext: {
                ...containerSecurityContext(),
                ...user,
                readOnlyRootFilesystem: true,
              },
              volumeMounts: [{ name: tmpOf(service).name, mountPath: "/tmp" }],
            };
          }),
          volumes: services.map(tmpOf),
        },
      },
    },
  };
}
