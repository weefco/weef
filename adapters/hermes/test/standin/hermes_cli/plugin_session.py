"""Stands in for Hermes's session surface: `STANDIN_SURFACE` names it, empty outside a session."""
import os


def session_surface():
    return os.environ.get("STANDIN_SURFACE", "")
