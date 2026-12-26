/**
 * Escapes an arbitrary string into a valid double-quoted HCL string literal.
 * Uses replacer callbacks for `$${` and `%%{` so JS `String.prototype.replace` never collapses `$$`.
 */
export function hclString(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/\$\{/g, () => "$${")
    .replace(/%\{/g, () => "%%{");
  return `"${escaped}"`;
}
