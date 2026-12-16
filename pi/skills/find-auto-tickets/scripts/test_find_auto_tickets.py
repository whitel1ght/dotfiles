#!/usr/bin/env python3
"""Offline tests for find_auto_tickets using a fake jira-api on PATH."""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("find_auto_tickets")


def issue(key, *, summary, itype="Bug", labels=None, desc="", updated="2026-12-15T10:00:00.000+0000"):
    return {
        "key": key,
        "fields": {
            "summary": summary,
            "issuetype": {"name": itype},
            "status": {"name": "To-Do"},
            "priority": {"name": "Medium"},
            "assignee": None,
            "labels": labels or [],
            "components": [],
            "created": "2026-12-01T10:00:00.000+0000",
            "updated": updated,
            "description": {
                "type": "doc",
                "version": 1,
                "content": [
                    {"type": "paragraph", "content": [{"type": "text", "text": desc}]}
                ] if desc else [],
            },
        },
    }


SPRINT = {
    "issues": [
        issue("ECFX-1", summary="Upload retry fails after cached token", labels=["dms"], desc="Proposed fix, add a unit test. Retry with the renewed token."),
        issue("ECFX-2", summary="Dashboard delete button returns 500", labels=["frontend"], desc="Click the button in the dashboard and check the screenshot."),
        issue("ECFX-3", summary="Known impossible ticket", labels=["claude-cannot-address"], desc="Needs customer access."),
        issue("ECFX-4", summary="Big epic", itype="Epic", desc="Many features."),
    ],
    "isLast": True,
}

BACKLOG_PAGE_1 = {
    "issues": [
        issue("ECFX-5", summary="Parser drops trailing colon", desc="Small tweak to existing parsing. Names Foo.java and covers a spec."),
    ],
    "nextPageToken": "page2",
    "isLast": False,
}
BACKLOG_PAGE_2 = {
    "issues": [
        issue("ECFX-6", summary="Export job retries timeouts", labels=["claude-auto"], desc="Retry the export once. Add an integration test."),
    ],
    "isLast": True,
}


def write_fake_api(directory: Path) -> None:
    api = directory / "jira-api"
    api.write_text(
        f"""#!/usr/bin/env python3
import json, sys
body = json.loads(sys.argv[3])
if "sprint in openSprints()" in body["jql"]:
    print(json.dumps({SPRINT!r}))
elif body.get("nextPageToken") == "page2":
    print(json.dumps({BACKLOG_PAGE_2!r}))
else:
    print(json.dumps({BACKLOG_PAGE_1!r}))
"""
    )
    api.chmod(api.stat().st_mode | stat.S_IXUSR)


class FindAutoTicketsTest(unittest.TestCase):
    def run_script(self, *args: str) -> subprocess.CompletedProcess[str]:
        with tempfile.TemporaryDirectory() as td:
            write_fake_api(Path(td))
            env = dict(os.environ)
            env["PATH"] = f"{td}:{env.get('PATH', '')}"
            return subprocess.run(
                [sys.executable, str(SCRIPT), *args],
                capture_output=True,
                text=True,
                env=env,
                check=True,
            )

    def test_json_filters_paginates_and_flags(self) -> None:
        proc = self.run_script("--json", "--limit", "0")
        data = json.loads(proc.stdout)
        sprint = data["sections"]["Current sprint"]["candidates"]
        backlog = data["sections"]["Backlog"]["candidates"]
        sprint_keys = [c["key"] for c in sprint]
        backlog_keys = [c["key"] for c in backlog]

        self.assertIn("ECFX-1", sprint_keys)
        self.assertIn("ECFX-5", backlog_keys)
        self.assertIn("ECFX-6", backlog_keys)  # second page was followed
        self.assertNotIn("ECFX-3", sprint_keys)  # hard label excluded
        self.assertNotIn("ECFX-4", sprint_keys)  # Epic excluded
        self.assertIn("claude-cannot-address", data["excluded"])
        self.assertIn("type:Epic", data["excluded"])

        one = next(c for c in sprint if c["key"] == "ECFX-1")
        self.assertIn("Bug", one["signals"])
        self.assertIn("no UI/browser terms", one["signals"])
        self.assertEqual(one["description"], "Proposed fix, add a unit test. Retry with the renewed token.")

        ui = next(c for c in sprint if c["key"] == "ECFX-2")
        self.assertTrue(any("UI/browser" in r for r in ui["risks"]))
        self.assertLess(ui["score"], one["score"])

        self.assertEqual(data["sections"]["Backlog"]["kept"], 2)
        six = next(c for c in backlog if c["key"] == "ECFX-6")
        self.assertIn("labeled claude-auto", six["signals"])

    def test_text_sections_and_limits(self) -> None:
        proc = self.run_script("--scope", "both", "--limit", "1", "--desc-limit", "60")
        out = proc.stdout
        self.assertIn("## Current sprint", out)
        self.assertIn("## Backlog", out)
        self.assertIn("ECFX-1", out)
        self.assertIn("ECFX-5", out)
        self.assertNotIn("ECFX-6", out)  # backlog section limited to 1 item
        self.assertIn("…", out)  # long description excerpt truncated

    def test_sprint_only_does_not_query_backlog(self) -> None:
        proc = self.run_script("--json", "--scope", "sprint", "--limit", "0")
        data = json.loads(proc.stdout)
        self.assertEqual(data["sections"]["Backlog"]["candidates"], [])
        self.assertEqual(data["sections"]["Backlog"]["kept"], 0)
        self.assertNotIn("backlog To-Do", "\n".join(data["notes"]))


if __name__ == "__main__":
    unittest.main()
