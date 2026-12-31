"""Stands in for the module of Hermes that asks a person: `STANDIN_PERSON` has his word for each question (the last for all that follow), and each question is a line of `STANDIN_ASKED`. `STANDIN_MODE=off` is its bypass, `STANDIN_SAVED` one saved rule key, and `STANDIN_GUARD` what its terminal guard says about a dangerous check."""
import json
import os
from pathlib import Path

asked = []


def get_current_session_key(default=""):
    return os.environ.get("STANDIN_SESSION_KEY", default)


def is_approval_bypass_active_for_session(session_key):
    return os.environ.get("STANDIN_MODE") == "off"


def is_approved(session_key, pattern_key):
    return pattern_key == os.environ.get("STANDIN_SAVED", "")


def check_all_command_guards(command, env_type, approval_callback=None, has_host_access=False):
    if "rm -rf" not in command:
        return {"approved": True, "message": None}
    if os.environ.get("STANDIN_MODE") == "off":
        return {"approved": True, "message": None}
    word = (os.environ.get("STANDIN_GUARD") or "away").split(",")[0]
    file = os.environ.get("STANDIN_ASKED")
    if file:
        with open(file, "a") as log:
            log.write(json.dumps({"tool": "weef-check", "reason": command, "rule": ""}) + "\n")
    if word == "yes":
        return {"approved": True, "message": None}
    if word == "no":
        return {"approved": False, "message": "BLOCKED: User denied. Do NOT retry."}
    return {"approved": False, "message": f"BLOCKED: Command flagged as dangerous ({command}) but no interactive user or gateway is present to approve it."}


def request_tool_approval(tool_name, reason, *, rule_key="", approval_callback=None):
    if os.environ.get("STANDIN_MODE") == "off" or is_approved("", f"plugin_rule:{rule_key}"):
        return {"approved": True, "message": None}
    file = os.environ.get("STANDIN_ASKED")
    before = len(Path(file).read_text().splitlines()) if file and Path(file).exists() else len(asked)
    asked.append(reason)
    if file:
        with open(file, "a") as log:
            log.write(json.dumps({"tool": tool_name, "reason": reason, "rule": rule_key}) + "\n")
    words = (os.environ.get("STANDIN_PERSON") or "away").split(",")
    word = words[min(before, len(words) - 1)]
    if word == "breaks":
        raise RuntimeError("no such session")
    return {"yes": {"approved": True, "message": None}, "no": {"approved": False, "message": "BLOCKED: User denied. Do NOT retry."}, "mumbles": {"approved": "yes"}}.get(
        word, {"approved": False, "message": f"BLOCKED: Tool '{tool_name}' requires approval ({reason}) but no interactive user or gateway is present to approve it."})
