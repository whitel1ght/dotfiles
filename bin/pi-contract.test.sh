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


expected = [
    "responses_functions",
    "responses_custom",
    "anthropic_tool",
    "interactions_tool",
    "completions_function",
    "completions_custom",
    "mistral_function",
    "gemini_function",
    "bedrock_tool",
]
actual = extract(
    {
        "tools": [
            {"type": "function", "name": "responses_functions"},
            {"type": "custom", "name": "responses_custom"},
            {"name": "anthropic_tool", "input_schema": {"type": "object"}},
            {"type": "function", "name": "interactions_tool"},
            {"type": "function", "function": {"name": "completions_function"}},
            {"type": "custom", "custom": {"name": "completions_custom"}},
            {"type": "function", "function": {"name": "mistral_function"}},
            {"functionDeclarations": [{"name": "gemini_function"}]},
        ],
        "toolConfig": {"tools": [{"toolSpec": {"name": "bedrock_tool"}}]},
    }
)
assert actual == expected, (actual, expected)

assert extract({}) == []
assert extract({"tools": []}) == []
assert extract(
    {
        "tools": [
            None,
            {},
            {"type": "function", "name": ""},
            {"type": "function", "function": {"name": ""}},
            {"type": "function", "parameters": {"properties": {"name": {"type": "string"}}}},
            {
                "type": "function",
                "function": {"name": 7},
                "parameters": {"properties": {"name": {"type": "string"}}},
            },
            {"functionDeclarations": [{"description": "no name"}, "bad"]},
            "not an object",
        ],
        "toolConfig": {"tools": "not a list"},
    }
) == []
print("pi-contract extractor: ok")
PY
