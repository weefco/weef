export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export function isJsonObject(value: unknown): value is { readonly [key: string]: JsonValue } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A writable twin of the `isJsonObject` shape, for a document assembled field by field. */
export type MutableJsonObject = { [key: string]: JsonValue };

export function sortedPythonJson(value: JsonValue, indent?: number): string {
  return dump(value, indent, 0, true);
}

export function documentOrderJson(value: JsonValue, indent?: number): string {
  return dump(value, indent, 0, false);
}

/** The one serializer behind every fingerprint, `## Inputs` block and `{item}` goal; callers pick whether keys sort. */
function dump(value: JsonValue, indent: number | undefined, level: number, sortKeys: boolean): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return pythonNumber(value);
  if (typeof value === "string") return pythonString(value);
  const gap = indent === undefined ? "" : " ".repeat(indent * level);
  const inner = indent === undefined ? "" : " ".repeat(indent * (level + 1));
  const nl = indent === undefined ? "" : "\n";
  const comma = indent === undefined ? ", " : ",";
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return `[${nl}${value.map((item) => `${inner}${dump(item, indent, level + 1, sortKeys)}`).join(`${comma}${nl}`)}${nl}${gap}]`;
  }
  const entries = Object.entries(value);
  if (sortKeys) entries.sort(([a], [b]) => compareCodePoints(a, b));
  if (entries.length === 0) return "{}";
  return `{${nl}${entries
    .map(([key, item]) => `${inner}${pythonString(key)}: ${dump(item, indent, level + 1, sortKeys)}`)
    .join(`${comma}${nl}`)}${nl}${gap}}`;
}

function pythonNumber(n: number): string {
  if (!Number.isFinite(n)) {
    throw new TypeError(`json.dumps cannot serialize ${n}`);
  }
  // Both print the shortest round-tripping form; they disagree only on integral floats (`2.0` vs `2`) and Python's
  // exponent window, beyond any graph bound.
  return String(n);
}

function pythonString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const cp = ch.codePointAt(0) as number;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (cp < 0x20) out += `\\u${cp.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return `${out}"`;
}

/** What Python's `str.isprintable()` refuses: `Other` or `Separator`, less U+0020 — which `str.isspace()` is not. */
const NON_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zs}\p{Zl}\p{Zp}]/u;

/** Python's `repr` of a JSON value: containers as Python literals, unprintables escaped as Python does. */
export function pyRepr(value: JsonValue | undefined): string {
  if (value === undefined || value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return String(value);          // a JS number carries no int/float tag
  if (typeof value === "string") return pyReprString(value);
  if (Array.isArray(value)) return `[${value.map((item) => pyRepr(item)).join(", ")}]`;
  return `{${Object.entries(value).map(([key, item]) => `${pyReprString(key)}: ${pyRepr(item)}`).join(", ")}}`;
}

/** Python's `str()`: a string stays bare, everything else reads as its `repr`. */
export function pyStr(value: JsonValue): string {
  return typeof value === "string" ? value : pyRepr(value);
}

export function pyList(items: readonly (JsonValue | undefined)[]): string {
  return `[${items.map((item) => pyRepr(item)).join(", ")}]`;
}

function pyReprString(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? "\"" : "'";
  let out = quote;
  for (const char of text) {
    const code = char.codePointAt(0) as number;
    if (char === "\\") out += "\\\\";
    else if (char === quote) out += `\\${quote}`;
    else if (char === "\n") out += "\\n";
    else if (char === "\r") out += "\\r";
    else if (char === "\t") out += "\\t";
    else if (NON_PRINTABLE.test(char) && code !== 0x20) {
      out += code < 0x100
        ? `\\x${code.toString(16).padStart(2, "0")}`
        : code < 0x10000
          ? `\\u${code.toString(16).padStart(4, "0")}`
          : `\\U${code.toString(16).padStart(8, "0")}`;
    } else out += char;
  }
  return out + quote;
}

/** The line and column, counted from 1, where a text stops being JSON; a text that only ends too soon stops at its end. */
export function jsonErrorPlace(text: string): { readonly line: number; readonly column: number } {
  let i = 0;
  const ws = (): void => { while (i < text.length && " \t\n\r".includes(text[i] as string)) i += 1; };
  const word = (w: string): boolean => {
    for (const ch of w) {
      if (text[i] !== ch) return false;
      i += 1;
    }
    return true;
  };
  const str = (): boolean => {
    i += 1;
    for (;;) {
      const ch = text[i];
      if (ch === undefined) return false;
      if (ch === '"') { i += 1; return true; }
      if (ch < " ") return false;
      if (ch !== "\\") { i += 1; continue; }
      const esc = text[i + 1];
      if (esc !== undefined && "\"\\/bfnrt".includes(esc)) { i += 2; continue; }
      if (esc !== "u") { i += 1; return false; }
      for (let k = 1; k <= 4; k += 1) {
        if (!/[0-9a-fA-F]/u.test(text[i + 1 + k] ?? "")) { i += 1 + k; return false; }
      }
      i += 6;
    }
  };
  const digits = (): void => { while (i < text.length && text[i]! >= "0" && text[i]! <= "9") i += 1; };
  const num = (): boolean => {
    if (text[i] === "-") i += 1;
    if (text[i] === "0") i += 1;
    else if (text[i] !== undefined && text[i]! >= "1" && text[i]! <= "9") digits();
    else return false;
    if (text[i] === ".") {
      i += 1;
      if (text[i] === undefined || text[i]! < "0" || text[i]! > "9") return false;
      digits();
    }
    if (text[i] === "e" || text[i] === "E") {
      i += 1;
      if (text[i] === "+" || text[i] === "-") i += 1;
      if (text[i] === undefined || text[i]! < "0" || text[i]! > "9") return false;
      digits();
    }
    return true;
  };
  const value = (): boolean => {
    const stack: { readonly close: string; readonly object: boolean }[] = [];
    let needKey = false;
    for (;;) {
      if (needKey) {
        ws();
        if (text[i] !== '"' || !str()) return false;
        ws();
        if (text[i] !== ":") return false;
        i += 1;
        needKey = false;
      }
      ws();
      const ch = text[i];
      if (ch === "{" || ch === "[") {
        const close = ch === "{" ? "}" : "]";
        i += 1;
        ws();
        if (text[i] === close) i += 1;
        else {
          stack.push({ close, object: ch === "{" });
          needKey = ch === "{";
          continue;
        }
      } else if (ch === '"') {
        if (!str()) return false;
      } else if (ch === "t") {
        if (!word("true")) return false;
      } else if (ch === "f") {
        if (!word("false")) return false;
      } else if (ch === "n") {
        if (!word("null")) return false;
      } else if (ch === "-" || (ch !== undefined && ch >= "0" && ch <= "9")) {
        if (!num()) return false;
      } else return false;
      for (;;) {
        if (stack.length === 0) return true;
        const top = stack[stack.length - 1] as { readonly close: string; readonly object: boolean };
        ws();
        if (text[i] === ",") {
          i += 1;
          if (top.object) needKey = true;
          break;
        }
        if (text[i] === top.close) {
          i += 1;
          stack.pop();
          continue;
        }
        return false;
      }
    }
  };
  if (value()) ws();
  if (i > text.length) i = text.length;
  let line = 1;
  let column = 1;
  for (let k = 0; k < i; k += 1) {
    if (text[k] === "\n") { line += 1; column = 1; } else column += 1;
  }
  return { line, column };
}

/** Code point order, which JS's code-unit order gets wrong for astral chars. */
export function compareCodePoints(a: string, b: string): number {
  const ac = Array.from(a);
  const bc = Array.from(b);
  for (let i = 0; i < Math.min(ac.length, bc.length); i += 1) {
    const x = (ac[i] as string).codePointAt(0) as number;
    const y = (bc[i] as string).codePointAt(0) as number;
    if (x !== y) return x < y ? -1 : 1;
  }
  return ac.length - bc.length;
}
