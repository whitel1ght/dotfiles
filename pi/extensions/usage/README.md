# usage

`/usage` opens a full-screen overlay with subscription usage bars for OpenAI
(ChatGPT/Codex plan), OpenCode Go, Qwen Token Plan and Claude Code.

- `R` refreshes; `Esc` (or `q`) closes.
- OpenAI reads the `openai-codex` bearer token from `pi auth` and queries
  `chatgpt.com/backend-api/wham/usage`; OpenCode Go reads the `opencode-go` API
  key from `pi auth` and queries `opencode.ai/inference/go/v1/usage`.
- Qwen runs `qwencloud subscription tokenplan status --edition individual
  --format json`.
- Claude Code runs `claude -p "/usage" --output-format json
  --no-session-persistence`; Claude itself handles its keychain credentials.
- A failing provider shows its own error row; the others still render.

Tests run with plain Node (v24 type stripping):

```sh
node --test --test-timeout=20000 *.test.ts
```
