"""Stands in for Hermes's approval-display redactor: one token shape is changed, clean text stays."""
import re


def redact_approval_display(text, *, force=False, prose=False):
    return re.sub(r"sk-[A-Za-z0-9]{10,}", "sk-***", str(text or ""))
