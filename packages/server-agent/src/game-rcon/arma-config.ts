// Strict RFC 8259 byte-preserving JSON patcher for Arma Reforger's `/rcon` settings (FR-9113, D3).
export interface ArmaReforgerRconSettings {
  readonly address: string;
  readonly port: number;
  readonly password: string;
  readonly permission: "monitor" | "admin";
}

export type ArmaReforgerConfigPatch =
  | { readonly changed: boolean; readonly bytes: Uint8Array }
  | undefined;

interface PropSpan {
  readonly valStart: number;
  readonly valEnd: number;
  readonly value: unknown;
}

interface ObjSpan {
  readonly open: number;
  readonly close: number;
  readonly props: Map<string, PropSpan>;
}

const MAX_BYTES = 1024 * 1024;
const MAX_DEPTH = 64;
const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;

function scanStrictJson(text: string): ObjSpan | undefined {
  let pos = 0;
  const len = text.length;
  const ws = () => {
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 32 || c === 9 || c === 10 || c === 13) pos += 1;
      else break;
    }
  };
  const scanString = (): string | undefined => {
    if (text.charCodeAt(pos) !== 34) return undefined;
    const start = pos;
    pos += 1;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 92) {
        pos += 2;
      } else if (c === 34) {
        pos += 1;
        return JSON.parse(text.slice(start, pos)) as string;
      } else {
        pos += 1;
      }
    }
    return undefined;
  };
  const scanValue = (depth: number): { ok: true; obj?: ObjSpan } | undefined => {
    if (depth > MAX_DEPTH) return undefined;
    ws();
    if (pos >= len) return undefined;
    const c = text.charCodeAt(pos);
    if (c === 123) {
      const obj = scanObject(depth + 1);
      return obj === undefined ? undefined : { ok: true, obj };
    }
    if (c === 91) {
      pos += 1;
      ws();
      if (text.charCodeAt(pos) === 93) {
        pos += 1;
        return { ok: true };
      }
      while (true) {
        if (scanValue(depth + 1) === undefined) return undefined;
        ws();
        if (text.charCodeAt(pos) === 44) {
          pos += 1;
        } else if (text.charCodeAt(pos) === 93) {
          pos += 1;
          return { ok: true };
        } else {
          return undefined;
        }
      }
    }
    if (c === 34) {
      return scanString() === undefined ? undefined : { ok: true };
    }
    const start = pos;
    while (pos < len && !/[\s,\]}]/.test(text[pos] ?? "")) pos += 1;
    return pos > start ? { ok: true } : undefined;
  };
  const scanObject = (depth: number): ObjSpan | undefined => {
    const open = pos;
    pos += 1;
    const props = new Map<string, PropSpan>();
    ws();
    if (text.charCodeAt(pos) === 125) {
      const close = pos;
      pos += 1;
      return { open, close, props };
    }
    while (true) {
      ws();
      const key = scanString();
      if (key === undefined || props.has(key)) return undefined;
      ws();
      if (text.charCodeAt(pos) !== 58) return undefined;
      pos += 1;
      ws();
      const valStart = pos;
      const val = scanValue(depth);
      if (val === undefined) return undefined;
      const valEnd = pos;
      props.set(key, {
        valStart,
        valEnd,
        value: val.obj ?? JSON.parse(text.slice(valStart, valEnd)),
      });
      ws();
      if (text.charCodeAt(pos) === 44) {
        pos += 1;
      } else if (text.charCodeAt(pos) === 125) {
        const close = pos;
        pos += 1;
        return { open, close, props };
      } else {
        return undefined;
      }
    }
  };

  ws();
  if (text.charCodeAt(pos) !== 123) return undefined;
  const root = scanObject(1);
  if (root === undefined) return undefined;
  ws();
  return pos === len ? root : undefined;
}

function isObjSpan(value: unknown): value is ObjSpan {
  return (
    value !== null && typeof value === "object" && "props" in value && value.props instanceof Map
  );
}

export function setArmaReforgerRcon(
  bytes: Uint8Array,
  settings: ArmaReforgerRconSettings | "off",
): ArmaReforgerConfigPatch {
  if (bytes.length > MAX_BYTES) return undefined;
  const bom = bytes.length >= 3 && UTF8_BOM.every((b, i) => bytes[i] === b);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bom ? bytes.subarray(3) : bytes,
    );
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  } catch {
    return undefined;
  }
  const root = scanStrictJson(text);
  if (root === undefined) return undefined;

  const rconProp = root.props.get("rcon");
  if (rconProp === undefined) {
    return settings === "off" ? { changed: false, bytes } : undefined;
  }
  if (!isObjSpan(rconProp.value)) return undefined;
  const rcon = rconProp.value;

  const desired: readonly [string, string | number][] =
    settings === "off"
      ? (() => {
          const pw = rcon.props.get("password");
          if (pw === undefined || pw.value === "") return [];
          if (typeof pw.value !== "string") return [["__invalid__", ""]];
          return [["password", ""]];
        })()
      : [
          ["address", settings.address],
          ["port", settings.port],
          ["password", settings.password],
          ["permission", settings.permission],
        ];
  if (desired.some(([k]) => k === "__invalid__")) return undefined;

  const edits: { start: number; end: number; text: string }[] = [];
  const missing: [string, string | number][] = [];
  for (const [key, val] of desired) {
    const existing = rcon.props.get(key);
    if (existing !== undefined) {
      if (existing.value !== val) {
        edits.push({ start: existing.valStart, end: existing.valEnd, text: JSON.stringify(val) });
      }
    } else {
      missing.push([key, val]);
    }
  }
  if (missing.length > 0) {
    const inside = text.slice(rcon.open + 1, rcon.close);
    const multiline = inside.includes("\n");
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    let insertion: string;
    if (!multiline) {
      const pairs = missing
        .map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`)
        .join(", ");
      insertion = rcon.props.size === 0 ? pairs : `, ${pairs}`;
      edits.push({ start: rcon.close, end: rcon.close, text: insertion });
    } else {
      const closeLineStart = text.lastIndexOf("\n", rcon.close) + 1;
      const closeIndent = text.slice(closeLineStart, rcon.close);
      const entryIndent =
        rcon.props.size > 0
          ? (() => {
              const firstKeyLine = text.lastIndexOf("\n", rcon.open + 1 + inside.search(/\S/)) + 1;
              return /^[ \t]*/.exec(text.slice(firstKeyLine))?.[0] ?? `${closeIndent}  `;
            })()
          : `${closeIndent}  `;
      const pairs = missing
        .map(([k, v]) => `${entryIndent}${JSON.stringify(k)}: ${JSON.stringify(v)}`)
        .join(`,${eol}`);
      if (rcon.props.size === 0) {
        edits.push({
          start: rcon.open + 1,
          end: rcon.close,
          text: `${eol}${pairs}${eol}${closeIndent}`,
        });
      } else {
        let lastValEnd = rcon.open + 1;
        for (const p of rcon.props.values()) if (p.valEnd > lastValEnd) lastValEnd = p.valEnd;
        edits.push({ start: lastValEnd, end: lastValEnd, text: `,${eol}${pairs}` });
      }
    }
  }

  if (edits.length === 0) return { changed: false, bytes };
  edits.sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of edits) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  const encoded = new TextEncoder().encode(out);
  const nextBytes = bom
    ? (() => {
        const buf = new Uint8Array(3 + encoded.length);
        buf.set(UTF8_BOM);
        buf.set(encoded, 3);
        return buf;
      })()
    : encoded;
  return {
    changed: Buffer.compare(Buffer.from(bytes), Buffer.from(nextBytes)) !== 0,
    bytes: nextBytes,
  };
}
