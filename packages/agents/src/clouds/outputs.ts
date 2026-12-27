/** Text of an infrastructure's outputs, for the clouds' facts. */

/** `value` as text; `undefined` for an empty one and for anything else. */
export const outputText = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

/** Those of `values` that are text. */
export const outputTexts = <K extends string>(
  values: Readonly<Record<K, unknown>>,
): Partial<Record<K, string>> =>
  Object.fromEntries(
    Object.entries(values).flatMap(([name, value]) => {
      const text = outputText(value);
      return text === undefined ? [] : [[name, text]];
    }),
  ) as Partial<Record<K, string>>;
