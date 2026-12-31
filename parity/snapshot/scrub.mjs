// What is replaced in every captured byte before it is written or compared: only values that differ from run to run. A change
// here means recording the baselines again.
//
//  1. `<TMP>`      a path under a scratch root of this run (addTmpRoot).
//  2. `<REPO>`     the path of the checkout.
//  3. `<RUN>`      the id of a run (`newRunId` in places.ts).
//  4. `<WALL_S>`   `waited_s` of a released gate, a clock reading that the next prompt repeats. `packages/core/test/gate-time.test.ts`
//                    holds what it may be.
//  5. `<ITEM_MS>`  the measured `ms` of a row in a consolidate batch.
//  6. `<AT_MS>`    a time of a run or of one of its steps: when it began, when it last changed and when it ended.

const esc = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * Not os.tmpdir() itself: a fixture may hold the text `/tmp/`, and it would be scrubbed on one machine and not on another.
 */
const tmpRoots = new Set();

export function addTmpRoot(dir) {
  tmpRoots.add(dir);
  return dir;
}

let repoRoot = "<REPO>";
export function setRepoRoot(dir) {
  repoRoot = dir;
}

/**
 * Drops the warnings on a probe that is not executable here: they tell of this machine's files. A text that is no JSON comes back
 * as it is.
 */
export function dropHostProbeWarnings(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return text;
  }
  if (doc === null || typeof doc !== "object" || !Array.isArray(doc["warnings"])) return text;
  const kept = doc["warnings"].filter((w) =>
    !(typeof w?.["msg"] === "string" && w["msg"].includes(" is not executable on the validating host")));
  if (kept.length === doc["warnings"].length) return text;
  if (kept.length === 0) delete doc["warnings"];
  else doc["warnings"] = kept;
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * A root ends where its last segment does: at a `/`, a quote (plain or JSON-escaped), whitespace, one of `, ; : | ) ] }`, or the end.
 * A `.` does not end it, since a segment may hold one (`/tmp/w.old`).
 */
const ROOT_CLOSED = "(?![^/\\s\"'`,;:|)\\]\\}\\\\])";

/**
 * A root begins anywhere but after a path character. The text is mostly JSON, where a line break is the two characters `\n`: a path
 * after that escape is at its start too.
 */
const ROOT_OPEN = "(?:(?<![\\w./~-])|(?<=\\\\[nrt]))";

function scrubRoot(text, root, spelling) {
  return text.replace(new RegExp(ROOT_OPEN + esc(root) + ROOT_CLOSED, "gu"), spelling);
}

export function scrub(text) {
  let out = text;
  // Longest first, so that a root inside another is replaced whole.
  const roots = [...tmpRoots].sort((a, b) => b.length - a.length);
  for (const root of roots) {
    if (root === "" || root === "/") continue;
    out = scrubRoot(out, root, "<TMP>");
  }
  out = scrubRoot(out, repoRoot, "<REPO>");
  out = out.replace(/\b\d{8}-\d{6}-[a-z0-9-]+-[0-9a-f]{6}\b/gu, "<RUN>");
  // The fence holds JSON inside a JSON string, so the key comes escaped as well. A gate may record a fraction (`wait_s: 0.5`): taking
  // only the whole part would leave `<WALL_S>.5`.
  out = out.replace(/(\\?"waited_s\\?":\s*)\d+(?:\.\d+)?/gu, "$1<WALL_S>");
  out = out.replace(/(\\?"ms\\?":\s*)-?\d+/gu, "$1<ITEM_MS>");
  out = out.replace(/(\\?"\w+AtMs\\?":\s*)-?\d+(?:\.\d+)?/gu, "$1<AT_MS>");
  return out;
}
