# OpenClaw Starter Kit

> A complete starter kit for setting up an OpenClaw AI agent with a coding pipeline (Cody), multi-model council reviews, and battle-tested workspace templates.

Built from real production deployments running 24/7 across 4 VPSes. Every config decision, every gotcha, and every fix is documented because we hit them first.

---

## What's Included

### 🧠 Workspace Templates
Sanitized, ready-to-customize markdown files that give your OpenClaw agent personality, memory, and operational discipline:

| File | Purpose |
|------|---------|
| `SOUL.md` | Agent personality & character |
| `IDENTITY.md` | Name, role, emoji |
| `USER.md` | About your human (customize this) |
| `AGENTS.md` | Full operating playbook — sub-agents, context budget, safety |
| `PRINCIPLES.md` | Decision framework & ethos |
| `BOOTSTRAP.md` | Silent session startup tasks |
| `HEARTBEAT.md` | Automated health checks & monitoring |
| `MEMORY.md` | Long-term memory structure |
| `TOOLS.md` | Local tool notes & channel refs |

### 🔨 Cody Pipeline (Coding Agent)
A full plan→review→build→verify→QC pipeline using Codex CLI:

```
.cody/
├── scripts/
│   ├── orchestrate.mjs    # Full pipeline orchestrator (plan, review, build, verify, QC)
│   ├── reviewer.mjs       # AI code review engine
│   └── gemini.mjs         # Gemini API helper for planning
├── config/
│   ├── pipeline.json      # Model assignments per stage
│   └── repos.json         # Project repo registry (customize)
└── prompts/
    ├── 00_prd.md          # PRD generation
    ├── 01_plan_mode.md    # Planning prompt
    ├── 02_plan_review.md  # Plan review prompt
    ├── 03_build_mode.md   # Build execution prompt
    ├── 04_verify_mode.md  # Verification prompt
    ├── 05_qc_review.md    # QC review prompt
    └── 06_project_plan.md # Project planning prompt
```

**Pipeline stages:**
1. **Plan** — Gemini generates implementation plan from task description
2. **Review** — Claude/Kimi reviews the plan for issues
3. **Approve** — Human or auto-approve gate
4. **Build** — Codex CLI executes the plan (full-auto mode)
5. **Verify** — Lint, typecheck, build verification
6. **QC** — Final quality check by Claude Opus

### 🏛️ Super Council (Multi-Model Expert Panel)
Spawn 4-6 AI models as expert reviewers in parallel waves:

```
skills/council/SKILL.md
```

Includes presets for:
- **Copy Review** — 4 members for content/marketing
- **System Audit** — 6 members in 3 waves for infrastructure
- **Code Review** — 4 members for pull requests

Uses model diversity (Claude, GPT, GLM, Gemini, Kimi) for adversarial scoring.

### 📖 VPS Setup Runbook
Complete guide for deploying OpenClaw on Hetzner:

```
docs/openclaw-vps-setup.md
```

Covers: provisioning, Docker setup, SSH unbricking, model providers, channel configs, known issues.

---

## Quick Start

### 1. Clone this repo into your OpenClaw workspace

```bash
git clone https://github.com/<your-org>/openclaw-starter-kit.git
cp -r openclaw-starter-kit/workspace/* ~/.openclaw/workspace/
```

### 2. Customize the templates

```bash
# Edit these to match your identity
nano ~/.openclaw/workspace/SOUL.md       # Your agent's personality
nano ~/.openclaw/workspace/IDENTITY.md   # Name, role
nano ~/.openclaw/workspace/USER.md       # About you
nano ~/.openclaw/workspace/AGENTS.md     # Your operating rules
```

### 3. Configure Cody pipeline

```bash
# Set your model preferences
nano ~/.openclaw/workspace/.cody/config/pipeline.json

# Register your repos
nano ~/.openclaw/workspace/.cody/config/repos.json
```

### 4. Install Codex CLI (for Cody pipeline)

```bash
mkdir -p ~/.tools
cd ~/.tools
npm init -y
npm install @openai/codex@0.104.0
```

### 5. Set up model providers in openclaw.json

See `docs/openclaw-vps-setup.md` Section 6 for the full `models.providers` block.

---

## Model Waterfall

Default priority order (all configured in templates):

| Priority | Model | Cost | Best For |
|----------|-------|------|----------|
| 1 | Claude Sonnet 4.6 | ~$3/MTok | Primary brain |
| 2 | GLM-5 | ~$0.80/MTok | Cheap agentic work |
| 3 | Kimi K2 Thinking Turbo | Free | Free fallback |
| 4 | GPT-5.4 | ~$2/MTok | OpenAI fallback |
| 5 | Gemini 3.1 Pro | Free tier | 1M context window |

---

## Known Issues & Fixes

All documented in `docs/openclaw-vps-setup.md` Section 14, including:

- **Gateway token mismatch** — sub-agents fail after restarts
- **Models "Unknown"** — missing `models.providers` config
- **Slack events silently dropped** — missing `chat:write` scope
- **PAT expiration** — tokens work on one instance but expired on another
- **Session file bloat** — slow startup from accumulated cron sessions

---

## License

MIT — use it however you want.
