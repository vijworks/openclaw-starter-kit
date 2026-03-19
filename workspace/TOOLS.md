# TOOLS.md — Local Notes

Purpose: short operator cheat sheet only. Not startup context. Not a dumping ground.

## Rules
- Do **not** load this whole file into startup context.
- Use skill `SKILL.md` files for detailed workflows.
- Put durable preferences/decisions in `MEMORY.md`, not here.
- Keep this file short; target under 8 KB.

## Core Tool Choices
- **Image generation/editing:** fal-image skill
- **Weather:** weather skill (bundled)
- **Audio transcription:** openai-whisper-api skill
- **Web scraping:** web_fetch → browserbase (fallback for JS-heavy sites)

## Coding Agents
- **Cody pipeline:** `.cody/scripts/orchestrate.mjs` — plan → review → build → verify → QC
- **Codex CLI:** `.tools/node_modules/.bin/codex`
- **Wrapper:** `scripts/cody.sh "task" [workdir]`

## Memory / Recall
- Long-term recall should be search-first, not preload
- Use `supermemory_search` for long-term recall, `grep`/`Read` for workspace files
