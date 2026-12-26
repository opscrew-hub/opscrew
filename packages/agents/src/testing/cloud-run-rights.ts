/**
 * What the login of an app's deploys may change on Cloud Run, by the infrastructure files that a
 * provision wrote: `services/<name>`, `workerPools/<name>` and `jobs/<name>`, and `project` for a
 * role on all of them. The tests' Google Cloud refuses everything else, as the real one.
 */
export function deployRights(terraform: string): string[] {
  const kinds: Record<string, string> = {
    google_cloud_run_v2_service: "services",
    google_cloud_run_v2_worker_pool: "workerPools",
    google_cloud_run_v2_job: "jobs",
  };
  const members = terraform.matchAll(/resource "(\w+)_iam_member" "\w+" \{\n([\s\S]*?)\n\}/g);
  return [...members].flatMap(([, type = "", body = ""]) => {
    if (!body.includes("google_service_account.deploy.email")) return [];
    if (!/role\s+= "roles\/run\.developer"/.test(body)) return [];
    if (type === "google_project") return ["project"];
    const kind = kinds[type];
    const [, name, each] =
      new RegExp(`name\\s+= ${type}\\.(\\w+)(\\[each\\.key\\])?\\.name`).exec(body) ?? [];
    if (kind === undefined || name === undefined) throw new Error(`What does ${type} give?`);
    const names =
      each === undefined
        ? terraform.matchAll(
            new RegExp(`resource "${type}" "${name}" \\{\\n\\s+name\\s+= "([^"]+)"`, "g"),
          )
        : terraform.matchAll(
            new RegExp(`\\{ ${kind === "jobs" ? "job" : "pool"} = "([^"]+)"`, "g"),
          );
    return [...names].map(([, one]) => `${kind}/${one}`);
  });
}
