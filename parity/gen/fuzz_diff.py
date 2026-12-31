#!/usr/bin/python3
"""Differential fuzzer for the validator: both doors on generated graphs, compared on accept/reject and the set of (node, field) pairs."""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from concurrent import futures
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import recipe  # noqa: E402


def run_case(ref, env, raw):
    """One document through the reference's `wf.py validate --json`, under `env` (the recipe)."""
    with tempfile.TemporaryDirectory(dir=str(env["TMPDIR"])) as td:
        p = Path(td) / "g.json"
        p.write_text(raw, encoding="utf-8")
        cp = subprocess.run([recipe.PY, *recipe.PY_FLAGS, str(Path(ref) / "wf.py"),
                             "validate", "--json", str(p)],
                            env=env, cwd=str(Path(env["TMPDIR"])),
                            capture_output=True, text=True, timeout=120)
        try:
            out = json.loads(cp.stdout)
        except ValueError:
            out = {"_stdout": cp.stdout.strip()}
        return cp.returncode, out

# Seconds after stdin closes to wait for the weef side's answers; a half still silent is killed and the run called stalled.
DRAIN_JOIN_S = float(os.environ.get("FUZZ_DRAIN_JOIN_S", "") or 300)

def node_key(node):
    """The parity contract's node key: '' for a graph-level row, a string id as written, and any
    junk the author put in `id` spelled the way validate-diff.ts spells it (its JSON text)."""
    if node is None:
        return ""
    return node if isinstance(node, str) else json.dumps(node, sort_keys=True, separators=(",", ":"),
                                                         ensure_ascii=False)


def pair_set(rows):
    return {(node_key(r[0]), r[1]) for r in rows}


def ours_rows(rows):
    return {(p[0], p[1]) for p in rows}


def compare(rc, out, mine):
    """(ok, why) under the parity contract."""
    if rc == 2:
        return mine["refused"], "the door wrote no verdict; weef produced one"
    got = ours_rows(mine["pairs"])
    if rc == 1:
        want = pair_set([(e.get("node"), e["field"]) for e in out.get("errors") or []])
        if mine["ok"]:
            return False, "reference refused, weef accepted (its rows %s)" % sorted(want)
        if want != got:
            return False, "error pairs: only reference %s, only weef %s" % (
                sorted(want - got), sorted(got - want))
        return True, ""
    if not mine["ok"]:
        return False, "reference accepted, weef refused: %s" % sorted(got)
    want = pair_set([(w.get("node"), w["field"]) if isinstance(w, dict) else ("", "")
                     for w in out.get("warnings") or []])
    warns = ours_rows(mine["warns"])
    if want != warns:
        return False, "warning pairs: only reference %s, only weef %s" % (
            sorted(want - warns), sorted(warns - want))
    return True, ""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--docs", required=True)
    ap.add_argument("--jobs", type=int, default=8)
    ap.add_argument("--ref", default=None)
    ap.add_argument("--budget-s", type=float, default=None,
                    help="wall-clock seconds this walk may spend; the overshoot is one reference call "
                         "(run_case's own 120 s, and they run in parallel) plus the answer drain. "
                         "Default: $FUZZ_BUDGET_S; unset or 0 means run all of --docs however long "
                         "that takes.")
    ap.add_argument("--chunk", type=int, default=64,
                    help="documents per step: the interval at which the budget is read")
    args = ap.parse_args()
    budget = args.budget_s
    if budget is None:
        budget = float(os.environ.get("FUZZ_BUDGET_S", "") or 0) or None
    with open(args.docs, encoding="utf-8") as lines:
        asked = lines.read().split("\n")

    if args.ref and Path(args.ref).is_dir():
        ref = Path(args.ref)
    else:
        sys.exit("no reference tree: pass --ref <export dir>")
    env_dir = Path(tempfile.gettempdir()) / "wf-fuzz-env"
    for d in ("home", "hermes_home", "stable_root", "tmp"):
        (env_dir / d).mkdir(parents=True, exist_ok=True)
    env = recipe.pinned_env(env_dir)

    # The walk stops only between chunks: validate-diff.ts slurps all stdin before answering, so `cases=` may be a prefix of FILE.
    proc = subprocess.Popen(
        ["bun", str(HERE.parent / "validate-diff.ts"),
         "--stdin-pairs", "--env-dir", str(env_dir)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, cwd=str(HERE.parent.parent))
    answers = []

    # Unread stdout fills at ~64 KB and stalls the weef half, which answers only after stdin closes, so drain while working.
    def drain(pipe, sink):
        for line in pipe:
            if line.strip() != "":
                sink.append(line)
    reader = threading.Thread(target=drain, args=(proc.stdout, answers), daemon=True)
    reader.start()

    # `fed` is every document written to stdin; the compared set is the prefix the reference half answered.
    fed, refs, spent = [], [], []
    stalled = ""           # why the walk stopped early, when for a stall
    started = time.monotonic()
    deadline = None if budget is None else started + budget

    def out_of_time():
        return deadline is not None and time.monotonic() >= deadline

    pool = futures.ThreadPoolExecutor(max_workers=args.jobs)
    while len(fed) < len(asked) and not out_of_time():
        batch = asked[len(fed):len(fed) + args.chunk]
        try:
            proc.stdin.write("\n".join(batch) + "\n")
            proc.stdin.flush()
        except BrokenPipeError:
            break   # the weef side is gone; its stderr is shown below
        fed.extend(batch)
        step = time.monotonic()
        todos = [pool.submit(lambda d: run_case(ref, env, d), d)
                 for d in batch]
        # Read the clock between reference calls: the budget's overshoot is at most one `run_case` (120 s, parallel).
        for one in todos:
            if out_of_time():
                break
            refs.append(one.result())
        if out_of_time():
            break
        spent.append(time.monotonic() - step)
        del spent[:-3]   # keep the last three steps
        # Stop when the next step's projected wall would pass the deadline.
        if deadline is not None and time.monotonic() + max(spent) >= deadline:
            break
    # Do not join in-flight calls: queued work is cancelled and in-flight work answers to `run_case`'s 120 s timeout.
    pool.shutdown(wait=False, cancel_futures=True)
    try:
        proc.stdin.close()
    except BrokenPipeError:
        pass
    # Wait at most `DRAIN_JOIN_S` (or budget/4) for the weef side after EOF; a half still silent is killed and the run marked stalled and non-zero.
    drain_s = DRAIN_JOIN_S if budget is None else min(DRAIN_JOIN_S, max(60.0, budget / 4))
    reader.join(drain_s)
    if reader.is_alive():
        stalled = "weef-side-silent-past-%ds" % int(drain_s)
        proc.kill()
        reader.join()
    stderr = proc.stderr.read()
    proc.wait()
    if proc.returncode not in (0, None):
        sys.stderr.write(stderr[-3000:])
        if not stalled:
            raise SystemExit("weef side failed")
    mine = [json.loads(line) for line in answers]
    if len(mine) < len(fed) and not stalled:
        raise SystemExit("weef side answered %d of %d" % (len(mine), len(fed)))
    docs = fed[:min(len(refs), len(mine))]

    bad = 0
    for i, (doc, (rc, out), m) in enumerate(zip(docs, refs, mine)):
        ok, why = compare(rc, out, m)
        if not ok:
            bad += 1
            print("case %d: %s\n  %s" % (i, why, doc))
            if bad >= 25:
                print("... stopped after 25")
                break
    accepted = sum(rc == 0 for rc, _ in refs[:len(docs)])
    print("fuzz cases=%d accepted=%d refused=%d mismatches=%d requested=%d elapsed_s=%.1f%s%s"
          % (len(docs), accepted, len(docs) - accepted, bad, len(asked), time.monotonic() - started,
             "" if budget is None else " budget_s=%.1f" % budget,
             "" if stalled == "" else " stalled=%s" % stalled))
    raise SystemExit(1 if (bad or stalled) else 0)


if __name__ == "__main__":
    main()
