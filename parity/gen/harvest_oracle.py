#!/usr/bin/env python3
"""Judge harvest-fuzz replies against the reference: JSONL `{"text", "schema"?}` in, `{"clean", "death", "death_schema"}` out."""
import json
import sys

import recipe

EXPORT = recipe.default_export("parity/gen/harvest_oracle.py")
recipe.apply_env(recipe.corpus_root(EXPORT))
sys.path.insert(0, str(EXPORT))
import wf  # noqa: E402

NO_FENCE = "no json fence found"
TOOL_CALL = ("reply is a serialized tool call rendered as text (tool-call-as-text; "
             "typed malformed turn; not harvestable)")

# The node schema for `death_schema` when the request names none: an object with one required string `n`.
DEATH_SCHEMA = {"type": "object", "required": ["n"], "properties": {"n": {"type": "string"}}}


def pin(verdict):
    """A verdict as the recorded table writes it: the answer, or the refusal by its kind."""
    got, err = verdict
    if err is None:
        return {"kind": "answer", "value": got}
    if err in (NO_FENCE, TOOL_CALL):
        return {"kind": "refused", "error": err}
    # Check the scan-skip guard first: its message also contains the generic decode failure.
    if "fallback scan skipped" in err:
        return {"kind": "refused", "reason": "scan-skipped"}
    if err.startswith("last json fence failed to parse: "):
        return {"kind": "refused", "reason": "decode-failed"}
    return {"kind": "refused", "reason": "other", "error": err}


def death(text):
    """The harvest-on-death bar without a schema: fenced block, last fence, object — or nothing."""
    hv = wf._harvest_death(text, None)
    return None if hv is None else hv["output"]


def death_with_schema(text, schema=DEATH_SCHEMA):
    """The same bar with a schema, where `None` is the untyped node."""
    hv = wf._harvest_death(text, schema)
    return None if hv is None else hv["output"]


def oracle():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request = json.loads(line)
        text = request["text"]
        # An explicit `null` is the untyped node; only an absent key falls back.
        death_schema = (death_with_schema(text, request["schema"]) if "schema" in request
                        else death_with_schema(text))
        verdict = pin(wf.extract_json(text))
        value = verdict.get("value")
        if verdict["kind"] == "answer" and isinstance(value, dict) \
                and set(value) == {"result"} and len(text.encode("utf-8", "replace")) > wf.HARVEST_SCAN_MAX_BYTES:
            verdict = {"kind": "answer", "result_len": len(value["result"])}
        print(json.dumps({"clean": verdict, "death": death(text),
                          "death_schema": death_schema}, ensure_ascii=False))


if __name__ == "__main__":
    oracle()
