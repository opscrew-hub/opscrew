import { isMap, isScalar, isSeq } from "yaml";

/** Inspect only the path that will be edited. Compose shares unrelated settings with anchors. */
export function editableMap(node: unknown) {
  return isMap(node) &&
    !node.anchor &&
    node.items.every(
      ({ key }) => isScalar(key) && typeof key.value === "string" && key.value !== "<<",
    )
    ? node
    : undefined;
}

export function literalString(node: unknown) {
  return isScalar(node) && !node.anchor && typeof node.value === "string" ? node.value : undefined;
}

export function literalStrings(node: unknown): string[] | undefined {
  if (!isSeq(node) || node.anchor) return undefined;
  const values: string[] = [];
  for (const item of node.items) {
    const value = literalString(item);
    if (value === undefined) return undefined;
    values.push(value);
  }
  return values;
}
