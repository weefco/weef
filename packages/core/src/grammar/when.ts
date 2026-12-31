import type { JsonValue } from "./types.ts";
import { pyRepr } from "../json.ts";
import type { CmpOp, NodeId, When } from "./types.ts";
import { nodeId, truthy } from "./wire.ts";
// The bounded `when` predicate language (wf/1): `and`/`or` do NOT short-circuit — both sides evaluate,
// and they yield operand VALUES, so only the top level applies `bool()`.

type ParsedWhen = { readonly ok: true; readonly when: When } | { readonly ok: false; readonly msg: string };

/** `error` is never a silent false: gates hold and agents spawn with `agent.when_error`. */
type WhenValue = { readonly kind: "value"; readonly value: boolean } | { readonly kind: "error"; readonly msg: string };

/** The suffix every admission refusal carries, word for word. */
const GRAMMAR =
  "grammar: out.<node>.<dotted.path> compared (== != > >= < <=) with literals, joined by and/or/not, parentheses allowed";

const CMPOPS: readonly CmpOp[] = ["==", "!=", ">", ">=", "<", "<="];

/** What counts as a space: Unicode White_Space plus the ASCII separators — not JS `\s`. */
const WHITESPACE_CHAR = /^[\t\n\v\f\r \x1c\x1d\x1e\x1f\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]$/u;
const IDENT_START = /^[A-Za-z_]$/;
const IDENT_CHAR = /^[A-Za-z0-9_.]$/;
const DIGIT = /^[0-9]$/;
const OCTAL = /^[0-7]$/;
const HEX = /^[0-9a-fA-F]$/;
/** UTF-8, by hand: the codec reads bytes and this module owns no platform API. */
function utf8(s: string): number[] {
  const out: number[] = [];
  for (const ch of s) {
    const cp = ch.codePointAt(0) as number;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return out;
}

type Tokens = { readonly toks: string[] } | { readonly error: string };

/** Error positions count CODE POINTS, not UTF-16 units: the source is walked through `Array.from`. */
function tokenize(src: string): Tokens {
  const cs = Array.from(src);
  const toks: string[] = [];
  let i = 0;
  while (i < cs.length) {
    const c = cs[i] as string;
    if (WHITESPACE_CHAR.test(c)) {
      i += 1;
      continue;
    }
    const two = `${c}${cs[i + 1] ?? ""}`;
    if (two === "==" || two === "!=" || two === ">=" || two === "<=") {
      toks.push(two);
      i += 2;
      continue;
    }
    if (c === ">" || c === "<" || c === "(" || c === ")" || c === ",") {
      toks.push(c);
      i += 1;
      continue;
    }
    if (IDENT_START.test(c)) {
      let j = i + 1;
      while (j < cs.length && IDENT_CHAR.test(cs[j] as string)) j += 1;
      toks.push(cs.slice(i, j).join(""));
      i = j;
      continue;
    }
    if (c === "'" || c === '"') {
      const closed = scanQuoted(cs, i);
      if (closed === null) return { error: `bad char ${pyRepr(c)} at ${i}` };
      toks.push(cs.slice(i, closed + 1).join(""));
      i = closed + 1;
      continue;
    }
    if (c === "-" || DIGIT.test(c)) {
      let j = c === "-" ? i + 1 : i;
      const first = j;
      while (j < cs.length && DIGIT.test(cs[j] as string)) j += 1;
      if (j > first) {
        if (cs[j] === "." && DIGIT.test(cs[j + 1] ?? "")) {
          j += 1;
          while (j < cs.length && DIGIT.test(cs[j] as string)) j += 1;
        }
        toks.push(cs.slice(i, j).join(""));
        i = j;
        continue;
      }
    }
    return { error: `bad char ${pyRepr(c)} at ${i}` };
  }
  return { toks };
}

/** An escape consumes the next character unless it is a newline; an unclosed literal returns no token. */
function scanQuoted(cs: readonly string[], start: number): number | null {
  const quote = cs[start] as string;
  let k = start + 1;
  while (k < cs.length) {
    const ch = cs[k] as string;
    if (ch === quote) return k;
    if (ch === "\\") {
      const next = cs[k + 1];
      if (next === undefined || next === "\n") return null;
      k += 2;
      continue;
    }
    k += 1;
  }
  return null;
}

function pyTypeName(v: JsonValue): string {
  if (v === null) return "NoneType";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
  if (typeof v === "string") return "str";
  return Array.isArray(v) ? "list" : "dict";
}

/** A value the language treats as a number in a comparison: `bool` is 1 and 0. */
function asNumber(v: JsonValue): number | null {
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  return null;
}

/** The language's `==`: never raises; false across types, bool is 1/0, lists and dicts compare structurally. */
function pyEq(a: JsonValue, b: JsonValue): boolean {
  const x = asNumber(a);
  const y = asNumber(b);
  if (x !== null || y !== null) return x !== null && y !== null && x === y;
  if (a === null || b === null) return a === null && b === null;
  if (typeof a === "string" || typeof b === "string") return a === b;
  const aArr = Array.isArray(a);
  if (aArr !== Array.isArray(b)) return false;
  if (aArr) {
    const la = a as readonly JsonValue[];
    const lb = b as readonly JsonValue[];
    return la.length === lb.length && la.every((item, i) => pyEq(item, lb[i] as JsonValue));
  }
  const ra = a as Readonly<Record<string, JsonValue>>;
  const rb = b as Readonly<Record<string, JsonValue>>;
  const keys = Object.keys(ra);
  return keys.length === Object.keys(rb).length && keys.every((k) => Object.hasOwn(rb, k) && pyEq(ra[k] as JsonValue, rb[k] as JsonValue));
}

type Ordered = { readonly cmp: number } | { readonly err: string };

/** The ordering law: numbers (bools included), strings by code point, lists lexicographically; anything else raises. */
function pyOrder(op: CmpOp, a: JsonValue, b: JsonValue): Ordered {
  const x = asNumber(a);
  const y = asNumber(b);
  if (x !== null && y !== null) return { cmp: Math.sign(x - y) };
  if (typeof a === "string" && typeof b === "string") {
    const xa = Array.from(a).map((c) => c.codePointAt(0) as number);
    const xb = Array.from(b).map((c) => c.codePointAt(0) as number);
    for (let i = 0; i < Math.min(xa.length, xb.length); i += 1) {
      const p = xa[i] as number;
      const q = xb[i] as number;
      if (p !== q) return { cmp: p < q ? -1 : 1 };
    }
    return { cmp: Math.sign(xa.length - xb.length) };
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const la = a as readonly JsonValue[];
    const lb = b as readonly JsonValue[];
    for (let i = 0; i < Math.min(la.length, lb.length); i += 1) {
      const step = pyOrder(op, la[i] as JsonValue, lb[i] as JsonValue);
      if ("err" in step) return step;
      if (step.cmp !== 0) return step;
    }
    return { cmp: Math.sign(la.length - lb.length) };
  }
  return { err: `'${op}' not supported between instances of '${pyTypeName(a)}' and '${pyTypeName(b)}'` };
}

type Decoded = { readonly value: string } | { readonly error: string };

/** Each input byte names the code point of the same number, so non-ASCII input arrives mojibake'd. */
function decodeUnicodeEscape(inner: string): Decoded {
  const bytes = utf8(inner);
  const SIMPLE: Readonly<Record<number, number>> = { 0x61: 0x07, 0x62: 0x08, 0x66: 0x0c, 0x6e: 0x0a, 0x72: 0x0d, 0x74: 0x09, 0x76: 0x0b };
  const parts: string[] = [];
  let i = 0;
  const hexAt = (width: number): { readonly value: number; readonly end: number } => {
    let value = 0;
    for (let k = 0; k < width; k += 1) {
      const b = bytes[i + 1 + k];
      if (b === undefined || !HEX.test(String.fromCharCode(b))) return { value: -1, end: i + k };
      value = value * 16 + (b % 16) + (b >= 0x41 ? 9 : 0);
    }
    return { value, end: i + width };
  };
  const fail = (start: number, end: number, reason: string): Decoded => ({
    error: `'unicodeescape' codec can't decode bytes in position ${start}-${end}: ${reason}`,
  });
  while (i < bytes.length) {
    const b = bytes[i] as number;
    if (b !== 0x5c) {
      parts.push(String.fromCodePoint(b));
      i += 1;
      continue;
    }
    const c = bytes[i + 1];
    if (c !== undefined && Object.hasOwn(SIMPLE, c)) {
      parts.push(String.fromCodePoint(SIMPLE[c] as number));
      i += 2;
      continue;
    }
    if (c === 0x55 || c === 0x75 || c === 0x78) {
      const width = c === 0x55 ? 8 : c === 0x75 ? 4 : 2;
      const reason = c === 0x55 ? "truncated \\UXXXXXXXX escape" : c === 0x75 ? "truncated \\uXXXX escape" : "truncated \\xXX escape";
      const start = i;
      i += 1;
      const got = hexAt(width);
      if (got.value < 0) return fail(start, got.end, reason);
      i = got.end + 1;
      if (c === 0x55 && got.value > 0x10ffff) return fail(start, i - 1, "illegal Unicode character");
      parts.push(String.fromCodePoint(got.value));
      continue;
    }
    if (c !== undefined && OCTAL.test(String.fromCharCode(c))) {
      let value = 0;
      let k = i + 1;
      for (let n = 0; n < 3 && k < bytes.length && OCTAL.test(String.fromCharCode(bytes[k] as number)); n += 1, k += 1) {
        value = value * 8 + ((bytes[k] as number) - 0x30);
      }
      parts.push(String.fromCodePoint(value));
      i = k;
      continue;
    }
    parts.push("\\");
    if (c === undefined) break;
    parts.push(String.fromCodePoint(c));
    i += 2;
  }
  return { value: parts.join("") };
}

/** A refusal in the words the author reads; parse and evaluate each catch it one level above where they raise it. */
class WhenThrow {
  readonly msg: string;
  constructor(msg: string) {
    this.msg = msg;
  }
}

type Parsed = { readonly when: When; readonly pos: number };

/** The frame budget of one parse, in recursive parser calls: a deep enough `when` would take the door down with a stack overflow. */
const MAX_PARSE_DEPTH = 980;

/** The words for running out of the frame budget, as the depth error reaches an author. */
const PARSE_TOO_DEEP = "RecursionError: maximum recursion depth exceeded";

/** One more frame, or the refusal. Every recursion in the parser below goes through this. */
function deeper(depth: number): number {
  if (depth + 1 > MAX_PARSE_DEPTH) throw new WhenThrow(PARSE_TOO_DEEP);
  return depth + 1;
}

/** `out` is the output map, so `out.` is the ref with the empty head; the head is claimed as a `NodeId`. */
function refToken(token: string): When {
  const segments = token.split(".").slice(1);
  if (segments.length === 0) return { kind: "outputs" };
  return { kind: "ref", node: nodeId(segments[0] as string), path: segments.slice(1) };
}

type Parser = (toks: readonly string[], pos: number, depth: number) => Parsed;

function parseJoin(keyword: "and" | "or", operand: Parser, join: (left: When, right: When) => When): Parser {
  return (toks, pos, depth) => {
    let left = operand(toks, pos, deeper(depth));
    while (left.pos < toks.length && toks[left.pos] === keyword) {
      const right = operand(toks, left.pos + 1, deeper(depth));
      left = { when: join(left.when, right.when), pos: right.pos };
    }
    return left;
  };
}

const parseAnd = parseJoin("and", parseNot, (left, right) => ({ kind: "and", left, right }));
const parseOr = parseJoin("or", parseAnd, (left, right) => ({ kind: "or", left, right }));

function parseNot(toks: readonly string[], pos: number, depth: number): Parsed {
  if (pos < toks.length && toks[pos] === "not") {
    const inner = parseNot(toks, pos + 1, deeper(depth));
    return { when: { kind: "not", operand: inner.when }, pos: inner.pos };
  }
  return parseCmp(toks, pos, deeper(depth));
}

/** Non-associative: `1 == 2 == 3` leaves a trailing `==`. */
function parseCmp(toks: readonly string[], pos: number, depth: number): Parsed {
  const left = parseAtom(toks, pos, deeper(depth));
  const op = CMPOPS.find((candidate) => candidate === toks[left.pos]);
  if (op === undefined) return left;
  const right = parseAtom(toks, left.pos + 1, deeper(depth));
  return { when: { kind: "cmp", op, left: left.when, right: right.when }, pos: right.pos };
}

function parseAtom(toks: readonly string[], pos: number, depth: number): Parsed {
  const t = toks[pos];
  if (t === undefined) throw new WhenThrow("unexpected end of expression");
  if (t === "(") {
    const inner = parseOr(toks, pos + 1, deeper(depth));
    if (toks[inner.pos] !== ")") throw new WhenThrow("missing )");
    return { when: inner.when, pos: inner.pos + 1 };
  }
  if (t.startsWith("'") || t.startsWith('"')) return { when: { kind: "lit", value: t }, pos: pos + 1 };
  if (/^-?\d+(\.\d+)?$/.test(t)) return { when: { kind: "lit", value: Number(t) }, pos: pos + 1 };
  if (t === "True" || t === "true") return { when: { kind: "lit", value: true }, pos: pos + 1 };
  if (t === "False" || t === "false") return { when: { kind: "lit", value: false }, pos: pos + 1 };
  if (t === "None") return { when: { kind: "lit", value: null }, pos: pos + 1 };
  if (t === "out" || t.startsWith("out.")) return { when: refToken(t), pos: pos + 1 };
  throw new WhenThrow(`unexpected token ${pyRepr(t)}`);
}

export function parseWhen(src: string): ParsedWhen {
  const scanned = tokenize(src);
  if ("error" in scanned) return { ok: false, msg: `when: ${scanned.error} (${GRAMMAR})` };
  if (scanned.toks.length === 0) return { ok: false, msg: `empty when expression (${GRAMMAR})` };
  try {
    const parsed = parseOr(scanned.toks, 0, 0);
    if (parsed.pos !== scanned.toks.length) {
      return { ok: false, msg: `when: unexpected token ${pyRepr(scanned.toks[parsed.pos])} (${GRAMMAR})` };
    }
    return { ok: true, when: parsed.when };
  } catch (e) {
    if (e instanceof WhenThrow) return { ok: false, msg: `when: ${e.msg} (${GRAMMAR})` };
    throw e;
  }
}

/** One `out.<head>.<path>` read, in its parts and as the exact source token: the ancestry error quotes the ref. */
type WhenRef = { readonly head: NodeId; readonly path: readonly string[]; readonly token: string };

/** The out-path tokens a raw `when` text mentions, scanned WITHOUT parsing: a reference inside a string literal still counts.
 *  `dotted` says a `.` followed the head even when no segment did (`out.a.`): the on_exit dependency law counts
 *  a head the moment the text reaches past it, while the schema advisory needs a real path under it. */
type OutPathRef = {
  readonly head: string;
  readonly dotted: boolean;
  readonly path: readonly string[];
};

const OUT_PATH = /out\.([A-Za-z0-9_-]+)((?:\.[A-Za-z0-9_-]*)*)/g;

export function outPathRefs(expr: string): readonly OutPathRef[] {
  const out: OutPathRef[] = [];
  for (const m of expr.matchAll(OUT_PATH)) {
    const tail = m[2] ?? "";
    out.push({ head: m[1] ?? "", dotted: tail.startsWith("."), path: tail.split(".").filter((s) => s !== "") });
  }
  return out;
}

/** The `out.<node>` heads a predicate reads, in source-token order and with duplicates; the bare `out` names no head. */
export function whenRefs(when: When): WhenRef[] {
  const refs: WhenRef[] = [];
  walk(when, (ref) => refs.push({ head: ref.node, path: ref.path, token: ["out", ref.node, ...ref.path].join(".") }));
  return refs;
}

function walk(when: When, onRef: (ref: Extract<When, { kind: "ref" }>) => void): void {
  switch (when.kind) {
    case "outputs":
    case "lit":
      return;
    case "ref":
      onRef(when);
      return;
    case "cmp":
      walk(when.left, onRef);
      walk(when.right, onRef);
      return;
    case "not":
      walk(when.operand, onRef);
      return;
    case "and":
    case "or":
      walk(when.left, onRef);
      walk(when.right, onRef);
      return;
  }
}

/** An absent path reads `null`, and the empty path (a bare `out`) reads as every committed output by node id. */
export type ReadOut = (path: readonly string[]) => JsonValue;

function evaluate(when: When, read: ReadOut): JsonValue {
  switch (when.kind) {
    case "outputs":
      return read([]);
    case "lit": {
      const v = when.value;
      if (typeof v !== "string") return v;
      const decoded = decodeUnicodeEscape(v.slice(1, -1));
      if ("error" in decoded) throw new WhenThrow(decoded.error);
      return decoded.value;
    }
    case "ref":
      return read([when.node, ...when.path]);
    case "cmp": {
      // Only the chosen operator runs, so `None > True` never poisons a valid `==`; both operands still evaluate.
      const left = evaluate(when.left, read);
      const right = evaluate(when.right, read);
      if (when.op === "==") return pyEq(left, right);
      if (when.op === "!=") return !pyEq(left, right);
      const ordered = pyOrder(when.op, left, right);
      if ("err" in ordered) throw new WhenThrow(ordered.err);
      return when.op === "<" ? ordered.cmp < 0 : when.op === "<=" ? ordered.cmp <= 0 : when.op === ">" ? ordered.cmp > 0 : ordered.cmp >= 0;
    }
    case "not":
      return !truthy(evaluate(when.operand, read));
    case "and":
    case "or": {
      // Both sides evaluate; the operator yields the chosen operand's VALUE, not a bool.
      const left = evaluate(when.left, read);
      const right = evaluate(when.right, read);
      return (when.kind === "and") === truthy(left) ? right : left;
    }
  }
}

export function evalWhen(when: When, read: ReadOut): WhenValue {
  try {
    return { kind: "value", value: truthy(evaluate(when, read)) };
  } catch (e) {
    if (e instanceof WhenThrow) return { kind: "error", msg: e.msg };
    throw e;
  }
}
