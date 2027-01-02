import { OpsCrewError } from "@opscrew/core";

/** Standard Kubernetes label marking resources managed by OpsCrew. */
export const OPSCREW_MANAGED_BY_LABEL = "app.kubernetes.io/managed-by";
export const OPSCREW_MANAGED_BY_VALUE = "opscrew";
export const OPSCREW_APP_LABEL = "opscrew.dev/app";
export const OPSCREW_ENV_LABEL = "opscrew.dev/env";
export const OPSCREW_COMPONENT_LABEL = "opscrew.dev/component";
export const OPSCREW_SECRET_HASH_ANNOTATION = "opscrew.dev/secret-hash";

/** SSA field manager used by OpsCrew CLI / `k8s-apply` mutations. */
export const OPSCREW_FIELD_MANAGER = "opscrew";
/** SSA field manager used exclusively by CI workflows for `containers[].image` updates. */
export const OPSCREW_CI_FIELD_MANAGER = "opscrew-ci";

/** DNS-1123 label pattern for Kubernetes namespaces. */
export const K8S_NAMESPACE_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Entry in `metadata.managedFields` returned by the Kubernetes API server. */
export interface K8sManagedFieldEntry {
  manager?: string;
  operation?: string;
  apiVersion?: string;
  time?: string;
  fieldsType?: string;
  fieldsV1?: Record<string, unknown>;
  subresource?: string;
}

/** Standard Kubernetes `ObjectMeta` fields OpsCrew inspects or sets. */
export interface K8sObjectMeta {
  name: string;
  namespace?: string;
  uid?: string;
  resourceVersion?: string;
  generation?: number;
  creationTimestamp?: string;
  /** Set once a delete was accepted, while the object is still listed. */
  deletionTimestamp?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  /** What made the object, such as the Job of a pod. */
  ownerReferences?: { apiVersion?: string; kind?: string; name?: string; uid?: string }[];
  managedFields?: K8sManagedFieldEntry[];
}

/** A generic Kubernetes API resource object. */
export interface K8sResource {
  apiVersion: string;
  kind: string;
  metadata: K8sObjectMeta;
  spec?: Record<string, unknown>;
  status?: Record<string, unknown>;
  data?: Record<string, string>;
  stringData?: Record<string, string>;
  type?: string;
  [key: string]: unknown;
}

/** A Kubernetes API list response (`*List`). */
export interface K8sList<T extends K8sResource = K8sResource> {
  apiVersion?: string;
  kind?: string;
  items: T[];
}

/** Canonical reference to a single resource inside a namespace. */
export interface K8sResourceRef {
  apiVersion: string;
  kind: string;
  name: string;
}

/** One cause entry inside a Kubernetes `Status.details.causes` payload. */
export interface K8sStatusCause {
  reason?: string;
  message?: string;
  field?: string;
}

/** Parsed Kubernetes API error (HTTP non-2xx) with redacted message and optional SSA causes. */
export class K8sApiError extends OpsCrewError {
  readonly status: number;
  readonly reason?: string;
  readonly causes: readonly K8sStatusCause[];

  constructor(
    status: number,
    message: string,
    options?: {
      code?: OpsCrewError["code"];
      hint?: string;
      reason?: string;
      causes?: readonly K8sStatusCause[];
      cause?: unknown;
    },
  ) {
    const code =
      options?.code ??
      (status === 401 || status === 403 ? "CREDENTIALS_INVALID" : "PROVIDER_ERROR");
    super(code, message, {
      ...(options?.hint !== undefined && { hint: options.hint }),
      ...(options?.cause !== undefined && { cause: options.cause }),
    });
    this.name = "K8sApiError";
    this.status = status;
    if (options?.reason !== undefined) this.reason = options.reason;
    this.causes = options?.causes ?? [];
  }
}

/** HTTP methods used by `@opscrew/connector-kubernetes`. */
export type K8sHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** One HTTP request sent through {@link K8sTransport}. */
export interface K8sTransportRequest {
  method: K8sHttpMethod;
  /** Absolute API path starting with `/` (e.g. `/apis/apps/v1/namespaces/app/deployments`). */
  path: string;
  /** Optional query parameters (entries with `undefined` are omitted). */
  query?: Readonly<Record<string, string | number | boolean | undefined>>;
  /** Optional request headers (never override `Authorization`). */
  headers?: Readonly<Record<string, string>>;
  /** UTF-8 request body. */
  body?: string;
  /** Request timeout in milliseconds (defaults to 30 seconds). */
  timeoutMs?: number;
  /** Optional abort signal (primarily for streaming requests). */
  signal?: AbortSignal;
}

/** Buffered HTTP response returned by {@link K8sTransport.request}. */
export interface K8sTransportResponse {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: string;
}

/** Streaming HTTP response returned by {@link K8sTransport.stream}. */
export interface K8sTransportStreamResponse {
  status: number;
  headers: Readonly<Record<string, string>>;
  chunks: AsyncIterable<string>;
}

/**
 * Injectable HTTPS transport for Kubernetes API requests. All unit tests run 100% offline by
 * providing an in-memory implementation of this interface.
 */
export interface K8sTransport {
  /** Normalized HTTPS base URL of the cluster API server (no trailing slash). */
  readonly clusterServer: string;
  /** Lower-case 64-hex SHA-256 fingerprint of the pinned cluster CA bundle. */
  readonly clusterCaSha256: string;
  /** Sends a buffered API request and returns status, headers, and UTF-8 body. */
  request(req: K8sTransportRequest): Promise<K8sTransportResponse>;
  /** Sends a streaming API request (used for `pods/log?follow=true`). */
  stream?(req: K8sTransportRequest): Promise<K8sTransportStreamResponse>;
  /** Registers a secret value so any transport error or diagnostic output masks it. */
  registerSecret?(value: string, label?: string): void;
  /** Redacts registered secrets and built-in secret patterns from text. */
  redact?(text: string): string;
}

/** Authentication mechanism resolved from kubeconfig or environment variables. */
export type K8sAuth =
  | {
      readonly kind: "bearer";
      readonly token: string;
    }
  | {
      /** A login that makes its token again while a command waits (`cloudClusterLogin`). */
      readonly kind: "login";
      readonly token: () => string;
    }
  | {
      readonly kind: "mtls";
      readonly clientCertPem: string;
      readonly clientKeyPem: string;
    }
  | {
      readonly kind: "exec";
      readonly apiVersion:
        | "client.authentication.k8s.io/v1"
        | "client.authentication.k8s.io/v1beta1";
      readonly command: string;
      readonly args: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
    };

/** Validated connection details for a single Kubernetes cluster context. */
export interface K8sConnectionConfig {
  readonly clusterServer: string;
  readonly caPem: string;
  readonly clusterCaSha256: string;
  readonly auth: K8sAuth;
  readonly contextName?: string;
  readonly namespace?: string;
}

/** Options for Server-Side Apply requests. */
export interface K8sApplyOptions {
  fieldManager: string;
  force?: boolean;
  dryRun?: boolean;
}

/** High-level typed Kubernetes API client built over {@link K8sTransport}. */
export interface K8sClient {
  readonly clusterServer: string;
  readonly clusterCaSha256: string;
  requestJson<T>(req: K8sTransportRequest): Promise<T>;
  requestText(req: K8sTransportRequest): Promise<string>;
  streamText(req: K8sTransportRequest): Promise<AsyncIterable<string>>;
  getResource(namespace: string, ref: K8sResourceRef): Promise<K8sResource | undefined>;
  listResources(
    namespace: string,
    apiVersion: string,
    kind: string,
    query?: Readonly<Record<string, string | number | boolean | undefined>>,
  ): Promise<K8sResource[]>;
  applyManifest(
    namespace: string,
    manifest: K8sResource,
    options: K8sApplyOptions,
  ): Promise<K8sResource>;
  createResource(namespace: string, resource: K8sResource): Promise<K8sResource>;
  deleteResource(
    namespace: string,
    ref: K8sResourceRef,
    query?: Readonly<Record<string, string | number | boolean | undefined>>,
    /** Refuses with a 409 when the object isn't this one, or changed since that version. */
    preconditions?: { readonly uid?: string; readonly resourceVersion?: string },
  ): Promise<"deleted" | "not-found">;
  registerSecret(value: string, label?: string): void;
  redact(text: string): string;
}

/** Metadata describing how an `(apiVersion, kind)` maps to a Kubernetes REST collection path. */
export interface K8sResourceRoute {
  readonly apiVersion: string;
  readonly kind: string;
  readonly plural: string;
  readonly namespaced: boolean;
}

/** Known Kubernetes API resource routes supported by Feature 111. */
export const K8S_RESOURCE_ROUTES: readonly K8sResourceRoute[] = [
  { apiVersion: "v1", kind: "Service", plural: "services", namespaced: true },
  { apiVersion: "v1", kind: "ConfigMap", plural: "configmaps", namespaced: true },
  { apiVersion: "v1", kind: "Secret", plural: "secrets", namespaced: true },
  { apiVersion: "v1", kind: "Pod", plural: "pods", namespaced: true },
  { apiVersion: "v1", kind: "Event", plural: "events", namespaced: true },
  {
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    plural: "persistentvolumeclaims",
    namespaced: true,
  },
  { apiVersion: "v1", kind: "Namespace", plural: "namespaces", namespaced: false },
  { apiVersion: "apps/v1", kind: "Deployment", plural: "deployments", namespaced: true },
  { apiVersion: "apps/v1", kind: "ReplicaSet", plural: "replicasets", namespaced: true },
  { apiVersion: "apps/v1", kind: "StatefulSet", plural: "statefulsets", namespaced: true },
  { apiVersion: "batch/v1", kind: "Job", plural: "jobs", namespaced: true },
  { apiVersion: "batch/v1", kind: "CronJob", plural: "cronjobs", namespaced: true },
  { apiVersion: "networking.k8s.io/v1", kind: "Ingress", plural: "ingresses", namespaced: true },
  {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    plural: "networkpolicies",
    namespaced: true,
  },
  {
    apiVersion: "autoscaling/v2",
    kind: "HorizontalPodAutoscaler",
    plural: "horizontalpodautoscalers",
    namespaced: true,
  },
  {
    apiVersion: "policy/v1",
    kind: "PodDisruptionBudget",
    plural: "poddisruptionbudgets",
    namespaced: true,
  },
] as const;

const ROUTE_BY_KEY = new Map<string, K8sResourceRoute>(
  K8S_RESOURCE_ROUTES.map((route) => [`${route.apiVersion}/${route.kind}`, route]),
);

/** Resolves the REST collection path for a namespaced resource `(apiVersion, kind)`. */
export function resourceCollectionPath(
  namespace: string,
  apiVersion: string,
  kind: string,
): string {
  const route = ROUTE_BY_KEY.get(`${apiVersion}/${kind}`);
  if (route === undefined || !route.namespaced) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Unsupported namespaced Kubernetes resource ${apiVersion}/${kind}.`,
      {
        hint: "OpsCrew only manages standard single-namespace workload, networking, autoscaling, config, and secret resources.",
      },
    );
  }
  const encodedNs = encodeURIComponent(namespace);
  const prefix = apiVersion === "v1" ? "/api/v1" : `/apis/${apiVersion}`;
  return `${prefix}/namespaces/${encodedNs}/${route.plural}`;
}

/** Resolves the REST item path for a single namespaced resource. */
export function resourceItemPath(namespace: string, ref: K8sResourceRef): string {
  return `${resourceCollectionPath(namespace, ref.apiVersion, ref.kind)}/${encodeURIComponent(ref.name)}`;
}

/** Deterministic comparator for sorting resource references or manifests. */
export function compareResourceKeys(
  a: { apiVersion: string; kind: string; name: string },
  b: { apiVersion: string; kind: string; name: string },
): number {
  return (
    a.apiVersion.localeCompare(b.apiVersion) ||
    a.kind.localeCompare(b.kind) ||
    a.name.localeCompare(b.name)
  );
}
