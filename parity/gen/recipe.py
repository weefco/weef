#!/usr/bin/python3
"""The hermetic recipe: how a program enters the pinned reference, in one place."""
import os
import sys
from pathlib import Path

# The pinned reference commit whose answers the recorded data holds.
REF = "74a5e0bbfce3fa44aff38b706e6f0f7a7c723d9b"

# The system interpreter, with no user site-packages and no .pyc written into the export tree.
PY = "/usr/bin/python3"
PY_FLAGS = ["-s", "-B"]

# The constant half of the environment; the other half is directories of the recipe (`pinned_env`).
PINS = {
    "PATH": "/usr/bin:/bin",
    "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "TZ": "UTC",
    "PYTHONHASHSEED": "0",
}


def default_export(who: str) -> Path:
    """The reference export, from `WEEF_REF` alone: the directory that holds `wf.py`."""
    override = os.environ.get("WEEF_REF", "").strip()
    if override:
        return Path(override)
    raise SystemExit(f"{who}: WEEF_REF is unset — export it as the reference export directory")


def corpus_root(export: Path | str) -> Path:
    """The directory an export stands in: `<root>/ref/<commit>` gives `<root>`."""
    resolved = Path(export).resolve()
    if len(resolved.parents) < 2:
        raise SystemExit(f"parity: {resolved} is not an export under <root>/ref/<commit>: "
                         "point WEEF_REF at that directory")
    return resolved.parents[1]


def pinned_env(env_dir: Path) -> dict:
    """The whole environment for one env dir: the same nine variables for every caller."""
    env = dict(PINS)
    env["HOME"] = str(Path(env_dir) / "home")
    env["HERMES_HOME"] = str(Path(env_dir) / "hermes_home")
    env["WF_ARGV_STABLE_ROOTS"] = str(Path(env_dir) / "stable_root")
    env["TMPDIR"] = str(Path(env_dir) / "tmp")
    return env


def apply_env(corpus: Path) -> None:
    """Make this process's own environment the recipe: set the nine pins and drop every other variable."""
    want = pinned_env(Path(corpus) / "env")
    for key, value in want.items():
        os.environ[key] = value
    for key in [k for k in os.environ if k not in want]:
        del os.environ[key]
