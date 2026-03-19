# BOOTSTRAP.md — Session Startup Tasks

> Runs silently at the start of every new OpenClaw session.
> Do not announce these actions unless something fails.

## Context Loading Guard
Startup context should stay lean.

Load only:
- `SOUL.md`
- `PRINCIPLES.md`
- `USER.md`
- `memory/YYYY-MM-DD.md` for today and yesterday
- `memory/lessons.md`

Do **not** preload:
- `MEMORY.md` (search on demand)
- Large archives or bulk notes
- Old daily logs

For prior work, decisions, dates, people, preferences, or todos, use targeted recall only:
- `supermemory_search` for long-term recall
- `grep` / `Read` with offset for workspace files
