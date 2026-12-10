import { CLOUD_TARGET_PROVIDERS } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { MODULE_FILES } from "./modules";

/** The body of `resource "<type>" "<name>"` (default `"this"`) in `source`. */
function resourceBody(source: string, resourceType: string): string {
  const [type, name] = resourceType.split(".");
  return (
    new RegExp(`resource "${type}" "${name ?? "this"}" \\{\\n([\\s\\S]*?)\\n\\}`).exec(
      source,
    )?.[1] ?? ""
  );
}

/** The `lifecycle` block of a resource's body. */
function lifecycle(body: string, type: string): string {
  const block = /\n {2}lifecycle \{\n([\s\S]*?)\n {2}\}/.exec(body);
  if (!block?.[1]) throw new Error(`no lifecycle block in ${type}.this`);
  return block[1];
}

/**
 * The attribute of a server resource's `body` that reads the module's `image` variable, itself
 * (`image`, Contabo's `image_id`) or through the locals and data sources of `main` built from it
 * (OVHcloud's `local.image_id`, the `kamatera_image` data source's id); or, where no attribute of
 * the server reads it, the nested block whose attributes do (UpCloud's `template`, whose `storage`
 * is the image), which `ignore_changes` then names whole.
 */
function imageAttribute(main: string, body: string): string | undefined {
  const definitions: [string, string][] = [
    ...[...main.matchAll(/^locals \{\n([\s\S]*?)^\}$/gm)].flatMap((block) =>
      [...(block[1] ?? "").matchAll(/^ {2}(\w+) += (.*)$/gm)].map((m): [string, string] => [
        `local.${m[1]}`,
        m[2] ?? "",
      ]),
    ),
    ...[...main.matchAll(/^data "(\w+)" "(\w+)" \{\n([\s\S]*?)^\}$/gm)].map(
      (m): [string, string] => [`data.${m[1]}.${m[2]}`, m[3] ?? ""],
    ),
  ];
  const references = new Set(["var.image"]);
  const reads = (text: string) =>
    [...references].some((ref) => new RegExp(`\\b${ref.replaceAll(".", "\\.")}\\b`).test(text));
  for (let grown = true; grown; ) {
    grown = false;
    for (const [name, text] of definitions) {
      if (!references.has(name) && reads(text)) {
        references.add(name);
        grown = true;
      }
    }
  }
  const attribute = [...body.matchAll(/^ {2}(\w+) += (.*)$/gm)].find((m) => reads(m[2] ?? ""));
  if (attribute) return attribute[1];
  const mapAttribute = [...body.matchAll(/^ {2}(\w+) += \{\n([\s\S]*?)\n {2}\}$/gm)].find((m) =>
    reads(m[2] ?? ""),
  );
  if (mapAttribute) return mapAttribute[1];
  return [...body.matchAll(/^ {2}(\w+) \{\n([\s\S]*?)\n {2}\}$/gm)].find((m) =>
    reads(m[2] ?? ""),
  )?.[1];
}

// `opscrew restore --server` rebuilds the server in place from a snapshot through the provider's
// API (024 D5), so the state's image no longer matches the server's: the next provision must
// plan no replacement for it.
describe("the server modules after a rebuild from a snapshot", () => {
  it.each(
    CLOUD_TARGET_PROVIDERS.map(({ terraform }) => [
      `${terraform.module.name}/main.tf`,
      terraform.serverResourceType,
    ]),
  )("%s ignores changes to the server's image", (file, type) => {
    const body = resourceBody(MODULE_FILES[file] ?? "", type);
    const image = imageAttribute(MODULE_FILES[file] ?? "", body);
    expect(image).toBeDefined();
    const ignored = /ignore_changes = \[([^\]]*)\]/.exec(lifecycle(body, type));
    expect(ignored?.[1]?.split(",").map((name) => name.trim())).toContain(image);
  });
});
