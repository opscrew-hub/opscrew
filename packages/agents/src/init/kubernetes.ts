import { isUserFacingError } from "@opscrew/core";
import type { PhaseDeps } from "../context";
import { kubernetesQuestionContext } from "../interview/kubernetes";
import { type CheckResult, failFrom } from "./check-result";

/** What a check says where OpsCrew talks to the cluster's API and needs no such program. */
export const NOT_NEEDED_FOR_KUBERNETES: CheckResult = {
  status: "skip",
  message: "Not needed: OpsCrew deploys to your Kubernetes cluster through its API.",
};

/**
 * The user's Kubernetes cluster: whether this computer has the interview's answers and a login for
 * it. It reads files and variables only; provision contacts the cluster and checks the login.
 */
export async function checkKubernetesLogin(
  deps: Pick<PhaseDeps, "paths" | "env">,
  deploysTo: string,
): Promise<CheckResult> {
  let context: Awaited<ReturnType<typeof kubernetesQuestionContext>>;
  try {
    context = await kubernetesQuestionContext(deps);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return failFrom(error);
  }
  const { previous, contexts = [], fromEnvironment } = context;
  const checksLater =
    "`opscrew design` and `opscrew provision` check what the login may do in the namespace.";
  if (fromEnvironment === true) {
    return {
      status: "pass",
      message: `${deploysTo} to your Kubernetes cluster, reached with the OPSCREW_K8S_* variables. ${checksLater}`,
    };
  }
  if (previous === undefined) {
    return {
      status: "fail",
      message: `${deploysTo} to a Kubernetes cluster you run, but OpsCrew has no answers about it on this computer.`,
      fix: "Run `opscrew interview` and answer the questions about your cluster: the kubeconfig context and the namespace.",
    };
  }
  const name = previous.context;
  if (name === undefined || !contexts.some((each) => each.name === name)) {
    return {
      status: "fail",
      message: `${deploysTo} to your Kubernetes cluster, but ${name === undefined ? "no login for it is set" : `your kubeconfig has no context "${name}"`} on this computer.`,
      fix: "Set KUBECONFIG to the kubeconfig that reaches the cluster, or run `opscrew interview` and choose another context.",
    };
  }
  return {
    status: "pass",
    message: `${deploysTo} to your Kubernetes cluster with the kubeconfig context "${name}". ${checksLater}`,
  };
}
