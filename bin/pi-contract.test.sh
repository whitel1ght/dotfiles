#!/bin/bash
# Tests the provider-payload tool-name extractor embedded in bin/pi-contract.
set -eu
cd "$(dirname "$0")"
python3 - <<'PY'
import json, re, subprocess, sys, tempfile
from pathlib import Path

script = Path("pi-contract").read_text()
match = re.search(
    r'tools_file="\$T/tools\.txt"\n'
    r'python3 - "\$T/payload\.json" > "\$tools_file" <<\'EOF\'\n'
    r'(.*?)\nEOF\n',
    script,
    re.S,
)
assert match, "tool extractor block not found in bin/pi-contract"
extractor = match.group(1)


def extract(payload):
    with tempfile.NamedTemporaryFile("w", suffix=".json") as f:
        json.dump(payload, f)
        f.flush()
        p = subprocess.run(
            [sys.executable, "-c", extractor, f.name],
            capture_output=True,
            text=True,
            check=True,
        )
    return p.stdout.splitlines()


actual = extract({
    "tools": [
        {"name": "responses_tool"},
        {"type": "function", "function": {"name": "completions_tool"}},
    ]
})
assert actual == ["responses_tool", "completions_tool"], actual
assert extract({}) == []
assert extract({
    "tools": [{"type": "function", "name": "root_tool"}],
    "input": [
        {
            "type": "additional_tools",
            "role": "developer",
            "tools": [
                {"type": "function", "name": "subagent"},
                {"type": "function", "name": "subagent_stop"},
            ],
        }
    ],
}) == ["root_tool", "subagent", "subagent_stop"]
assert extract({"tools": [
    None, {}, {"name": ""}, {"name": 7}, {"function": {"name": ""}},
    {"function": "bad"}, "not an object",
]}) == []
assert extract({
    "input": [
        "plain text",
        None,
        {},
        {"tools": [{"type": "function", "name": "untyped_tool"}]},
        {"type": "message", "role": "user", "tools": [{"type": "function", "name": "message_tool"}]},
        {"type": "additional_tools", "role": "user", "tools": "not a list"},
        {"type": "additional_tools", "role": "user", "tools": [None, {}, {"type": "function", "name": ""}]},
        {"type": "additional_tools", "role": "user", "tools": [{
            "type": "function",
            "name": "outer_tool",
            "nested": {"tools": [{"type": "function", "name": "nested_tool"}]},
        }]},
    ]
}) == ["outer_tool"]
assert extract({"input": {"type": "additional_tools", "tools": [{"name": "object_input_tool"}]}}) == []
print("pi-contract extractor: ok")
PY
