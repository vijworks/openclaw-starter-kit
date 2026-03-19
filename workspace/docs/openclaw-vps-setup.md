# OpenClaw VPS Setup — Hetzner Runbook

> **Purpose:** Definitive guide for provisioning a new OpenClaw agent on a Hetzner VPS.
> Based on real deployments of Flo (Slack), Atlas (Telegram), Neo (Discord), and Jarvis (WhatsApp+Telegram).
> **Last updated:** 2026-03-19

---

## Table of Contents

1. [Prerequisites](#1-prerequisites)
2. [Hetzner VPS Provisioning](#2-hetzner-vps-provisioning)
3. [SSH Access & Unbricking](#3-ssh-access--unbricking)
4. [Docker & OpenClaw Installation](#4-docker--openclaw-installation)
5. [OpenClaw Configuration](#5-openclaw-configuration)
6. [Model Providers (Brain Waterfall)](#6-model-providers-brain-waterfall)
7. [Channel Setup](#7-channel-setup)
8. [Environment Variables](#8-environment-variables)
9. [Skills Installation](#9-skills-installation)
10. [Cody CLI (Coding Agent)](#10-cody-cli-coding-agent)
11. [Workspace Files](#11-workspace-files)
12. [Supermemory Plugin](#12-supermemory-plugin)
13. [Verification Checklist](#13-verification-checklist)
14. [Known Issues & Fixes](#14-known-issues--fixes)
15. [Agent VPS Registry](#15-agent-vps-registry)

---

## 1. Prerequisites

Before starting, have ready:

- [ ] Hetzner account with API token (or manual console access)
- [ ] SSH key pair for Jarvis→Agent access (`~/.openclaw/workspace/.ssh/id_ed25519`)
- [ ] Anthropic API key (`sk-ant-api03-...`)
- [ ] GitHub PAT with repo access (`ghp_...`)
- [ ] Supabase PAT (`sbp_...`)
- [ ] Supabase Service Role Key (for DB access)
- [ ] Channel-specific tokens (Slack bot token, Telegram bot token, or Discord bot token)
- [ ] OpenAI API key (for Codex CLI + GPT fallback)
- [ ] Additional API keys: FAL_KEY, BRAVE_API_KEY, KIMI_API_KEY, ZAI_API_KEY

---

## 2. Hetzner VPS Provisioning

### Recommended Specs

| Use Case | Server Type | RAM | Cost |
|----------|-------------|-----|------|
| Light agent (chat only) | CX22 | 4GB | ~€4/mo |
| Standard agent (chat + builds) | CX32 | 8GB | ~€8/mo |
| Heavy agent (builds + sub-agents) | CX42 | 16GB | ~€16/mo |

- **OS:** Ubuntu 24.04 LTS (arm64 preferred for cost)
- **Location:** Helsinki (hel1) or Falkenstein (fsn1) — EU for GDPR
- **Firewall:** Allow SSH (22) only. OpenClaw uses WebSocket internally (no inbound ports needed for Socket Mode/Telegram/Discord)

### Provisioning via CLI

```bash
hcloud server create \
  --name openclaw-<agent-name> \
  --type cx32 \
  --image ubuntu-24.04 \
  --location hel1 \
  --ssh-key <your-key-name>
```

### Provisioning via Console

1. Hetzner Cloud Console → Servers → Add Server
2. Select Ubuntu 24.04, cx32, Helsinki
3. Add SSH key
4. Name: `openclaw-<agent-name>`
5. Create

---

## 3. SSH Access & Unbricking

### Add Jarvis SSH Key

From Jarvis VPS, copy the public key to the new server:

```bash
ssh-copy-id -i /home/node/.openclaw/workspace/.ssh/id_ed25519 root@<NEW_VPS_IP>
```

Or manually:

```bash
# On the new VPS
mkdir -p ~/.ssh
echo "<contents of id_ed25519.pub>" >> ~/.ssh/authorized_keys
chmod 700 ~/.ssh
chmod 600 ~/.ssh/authorized_keys
```

### Verify Access

```bash
ssh -i /home/node/.openclaw/workspace/.ssh/id_ed25519 root@<NEW_VPS_IP> 'hostname && uname -a'
```

### ⚠️ Unbricking Measures

If the agent becomes unresponsive:

```bash
# 1. Check container status
ssh root@<IP> 'docker ps && docker logs --tail 20 openclaw-<name> 2>&1'

# 2. Restart container (fixes most issues)
ssh root@<IP> 'docker restart openclaw-<name>'

# 3. Full stop + start (fixes gateway token mismatch)
ssh root@<IP> 'docker stop openclaw-<name> && docker start openclaw-<name>'

# 4. Nuclear: recreate container (loses in-memory state)
ssh root@<IP> 'cd /root/openclaw && docker compose down && docker compose up -d'

# 5. Fix config errors
ssh root@<IP> 'python3 -c "
import json
with open(\"/root/.openclaw-data/openclaw-home/openclaw.json\") as f:
    cfg = json.load(f)
# Fix whatever is broken...
with open(\"/root/.openclaw-data/openclaw-home/openclaw.json\", \"w\") as f:
    json.dump(cfg, f, indent=2)
"'

# 6. Clear session bloat if startup is slow
ssh root@<IP> 'rm -f /root/.openclaw-data/openclaw-home/agents/main/sessions/*.deleted.*'
```

---

## 4. Docker & OpenClaw Installation

```bash
ssh root@<NEW_VPS_IP>

# Install Docker
curl -fsSL https://get.docker.com | sh
systemctl enable docker

# Install Docker Compose (if not bundled)
apt-get install -y docker-compose-plugin

# Clone OpenClaw
git clone https://github.com/openclaw/openclaw.git /root/openclaw
cd /root/openclaw

# Build the image
docker build -t openclaw:local .

# Create data directories
mkdir -p /root/.openclaw-data/openclaw-home/workspace
mkdir -p /root/.openclaw-data/openclaw-home/agents/main/sessions
mkdir -p /root/.openclaw-data/openclaw-home/extensions

# Create .env for Docker Compose
cat > /root/openclaw/.env << 'EOF'
OPENCLAW_CONFIG_DIR=/root/.openclaw-data/openclaw-home
OPENCLAW_WORKSPACE_DIR=/root/.openclaw-data/openclaw-home/workspace
OPENCLAW_GATEWAY_TOKEN=<generate-with: openssl rand -hex 16>
OPENCLAW_IMAGE=openclaw:local
EOF
```

### Container Naming

By default Docker Compose creates `openclaw-openclaw-gateway-1`. To get a clean name:

```bash
# In docker-compose.yml, add under the gateway service:
container_name: openclaw-<agent-name>
```

### Start

```bash
cd /root/openclaw
docker compose up -d
docker logs -f openclaw-<agent-name>  # Watch for clean boot
```

---

## 5. OpenClaw Configuration

Create `/root/.openclaw-data/openclaw-home/openclaw.json`:

```json
{
  "version": 2,
  "gateway": {
    "auth": {
      "mode": "token",
      "token": "<same-as-OPENCLAW_GATEWAY_TOKEN-in-.env>"
    },
    "controlUi": {
      "enabled": true
    }
  },
  "agents": {
    "defaults": {
      "model": {
        "primary": "anthropic-apikey/claude-sonnet-4-6",
        "fallbacks": [
          "zai-glm/glm-5",
          "kimi-proxy/kimi-k2-thinking-turbo",
          "openai-fallback/gpt-5.4",
          "gemini/gemini-3.1-pro-preview"
        ]
      },
      "contextPruning": {
        "mode": "cache-ttl",
        "ttl": "1h"
      },
      "compaction": {
        "mode": "safeguard",
        "reserveTokensFloor": 8000,
        "memoryFlush": {
          "enabled": true,
          "softThresholdTokens": 4000
        }
      },
      "heartbeat": {
        "every": "2h"
      },
      "maxConcurrent": 2,
      "subagents": {
        "maxConcurrent": 2,
        "model": {
          "primary": "anthropic-apikey/claude-sonnet-4-6",
          "fallbacks": [
            "zai-glm/glm-5",
            "kimi-proxy/kimi-k2-thinking-turbo",
            "openai-fallback/gpt-5.4",
            "gemini/gemini-3.1-pro-preview"
          ]
        }
      }
    }
  },
  "channels": {
    "_comment": "See Section 7 for channel-specific config"
  },
  "models": {
    "_comment": "See Section 6 for full model providers"
  },
  "env": {
    "vars": {
      "_comment": "See Section 8 for all env vars"
    }
  }
}
```

### ⚠️ Config Pitfalls (Learned the Hard Way)

- **No `brain` root key** — OpenClaw 2026.3.14+ doesn't support it. Causes silent config rejection.
- **No `auth.order` key** — Not a valid schema field. Use `agents.defaults.model.primary` + `fallbacks`.
- **`gateway.auth.token` must match `OPENCLAW_GATEWAY_TOKEN`** in `.env` — mismatch = sub-agents can't connect.
- **`models.providers` section is REQUIRED** — Without it, model names resolve to "Unknown model" even if listed in fallbacks.
- **`dmPolicy: "open"` requires `allowFrom: ["*"]`** — OpenClaw validates this and rejects config without it.

---

## 6. Model Providers (Brain Waterfall)

This is the **critical section** most people miss. Model names in `agents.defaults.model` are just references — you need the `models.providers` block to tell OpenClaw HOW to reach each model.

Add this to `openclaw.json`:

```json
{
  "models": {
    "mode": "merge",
    "providers": {
      "anthropic-apikey": {
        "baseUrl": "https://api.anthropic.com",
        "apiKey": "<ANTHROPIC_API_KEY>",
        "api": "anthropic-messages",
        "models": [
          {
            "id": "claude-sonnet-4-6",
            "name": "Claude Sonnet 4.6 (API Key)",
            "api": "anthropic-messages",
            "reasoning": true,
            "input": ["text", "image"],
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
            "contextWindow": 200000,
            "maxTokens": 16384
          }
        ]
      },
      "zai-glm": {
        "baseUrl": "https://open.bigmodel.cn/api/paas/v4",
        "apiKey": "<ZAI_API_KEY>",
        "api": "openai-completions",
        "models": [
          {
            "id": "glm-5",
            "name": "GLM-5",
            "api": "openai-completions",
            "reasoning": true,
            "input": ["text", "image"],
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
            "contextWindow": 200000,
            "maxTokens": 16384
          }
        ]
      },
      "kimi-proxy": {
        "baseUrl": "https://api.kimi.com/coding/v1",
        "apiKey": "<KIMI_API_KEY>",
        "api": "openai-completions",
        "models": [
          {
            "id": "kimi-k2-thinking-turbo",
            "name": "Kimi K2 Thinking Turbo",
            "api": "openai-completions",
            "reasoning": true,
            "input": ["text", "image"],
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
            "contextWindow": 262144,
            "maxTokens": 16384
          }
        ]
      },
      "kimi": {
        "baseUrl": "https://api.kimi.com/coding/v1",
        "apiKey": "<KIMI_API_KEY>",
        "api": "openai-completions",
        "models": [
          {
            "id": "kimi-k2.5",
            "name": "Kimi K2.5",
            "api": "openai-completions",
            "reasoning": true,
            "input": ["text", "image"],
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
            "contextWindow": 262144,
            "maxTokens": 16384
          }
        ]
      },
      "openai-fallback": {
        "baseUrl": "https://api.openai.com/v1",
        "apiKey": "<OPENAI_API_KEY>",
        "api": "openai-completions",
        "models": [
          {
            "id": "gpt-5.4",
            "name": "GPT-5.4",
            "api": "openai-completions",
            "reasoning": true,
            "input": ["text", "image"],
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
            "contextWindow": 200000,
            "maxTokens": 16384
          }
        ]
      },
      "gemini": {
        "baseUrl": "https://generativelanguage.googleapis.com/v1beta/openai",
        "apiKey": "<GEMINI_API_KEY>",
        "api": "openai-completions",
        "models": [
          {
            "id": "gemini-3.1-pro-preview",
            "name": "Gemini 3.1 Pro Preview",
            "api": "openai-completions",
            "reasoning": true,
            "input": ["text", "image"],
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
            "contextWindow": 1000000,
            "maxTokens": 32768,
            "compat": {
              "supportsStore": false,
              "supportsReasoningEffort": false
            }
          }
        ]
      }
    }
  }
}
```

### Model Waterfall Priority

| Priority | Provider/Model | Cost | Use Case |
|----------|---------------|------|----------|
| 1 | `anthropic-apikey/claude-sonnet-4-6` | ~$3/MTok | Primary brain |
| 2 | `zai-glm/glm-5` | ~$0.80/MTok | Cheap, good for agentic work |
| 3 | `kimi-proxy/kimi-k2-thinking-turbo` | Free | Free fallback, reasoning |
| 4 | `openai-fallback/gpt-5.4` | ~$2/MTok | OpenAI fallback |
| 5 | `gemini/gemini-3.1-pro-preview` | Free tier | Google fallback, 1M context |

---

## 7. Channel Setup

### Slack (Socket Mode — no HTTPS needed)

**Prerequisites:**
1. Create Slack App at https://api.slack.com/apps
2. Enable **Socket Mode** (Settings → Socket Mode → Enable)
3. Generate **App-Level Token** with `connections:write` scope → `xapp-...`
4. Add **Bot Token Scopes** (OAuth & Permissions):
   - `app_mentions:read` — receive @mentions
   - `channels:history`, `channels:read` — read public channels
   - `groups:history`, `groups:read` — read private channels
   - `im:history`, `im:read`, `im:write` — DMs
   - `mpim:history`, `mpim:read` — group DMs
   - **`chat:write`** — ⚠️ CRITICAL: Without this, events are received but silently dropped
   - `files:read`, `files:write` — file access
   - `users:read`, `users:read.email` — user info
   - `reactions:read` — reactions
5. Enable **Event Subscriptions** (subscribe to bot events):
   - `app_mention`
   - `message.channels`
   - `message.groups`
   - `message.im`
6. Install app to workspace → copy **Bot User OAuth Token** (`xoxb-...`)

**Config:**

```json
{
  "channels": {
    "slack": {
      "enabled": true,
      "accounts": {
        "default": {
          "botToken": "xoxb-...",
          "appToken": "xapp-...",
          "signingSecret": "..."
        }
      },
      "groupPolicy": "open",
      "dmPolicy": "open",
      "allowFrom": ["*"]
    }
  }
}
```

### Telegram

**Prerequisites:**
1. Create bot via @BotFather → get token
2. Note the chat ID for delivery target (user or group)

**Config:**

```json
{
  "channels": {
    "telegram": {
      "enabled": true,
      "accounts": {
        "default": {
          "token": "<TELEGRAM_BOT_TOKEN>"
        }
      },
      "dmPolicy": "open",
      "allowFrom": ["*"]
    }
  }
}
```

### Discord

**Prerequisites:**
1. Create Discord Application at https://discord.com/developers
2. Create Bot → get token
3. Enable Message Content Intent, Server Members Intent
4. Invite bot to server with appropriate permissions

**Config:**

```json
{
  "channels": {
    "discord": {
      "enabled": true,
      "accounts": {
        "default": {
          "token": "<DISCORD_BOT_TOKEN>"
        }
      },
      "dmPolicy": "open",
      "groupPolicy": "open",
      "allowFrom": ["*"]
    }
  }
}
```

### WhatsApp

Requires WhatsApp Web linking via QR code through the OpenClaw CLI. More complex setup — see main OpenClaw docs.

---

## 8. Environment Variables

Add to `openclaw.json` under `env.vars`:

```json
{
  "env": {
    "vars": {
      "ANTHROPIC_API_KEY": "sk-ant-api03-...",
      "OPENAI_API_KEY": "sk-proj-...",
      "GITHUB_PAT": "ghp_...",
      "SUPABASE_PAT": "sbp_...",
      "SUPABASE_SERVICE_ROLE_KEY": "eyJhbGci...",
      "SUPABASE_URL": "https://nfrgpkjuwvavdbhguzot.supabase.co",
      "FAL_KEY": "...",
      "FAL_API_KEY": "...",
      "BRAVE_API_KEY": "...",
      "KIMI_API_KEY": "sk-kimi-...",
      "ZAI_API_KEY": "..."
    }
  }
}
```

### ⚠️ PAT Sync Warning

PATs in `env.vars` are config-time values. If Jarvis rotates a PAT, **all agent VPSes need the new value pushed manually**. This was a real issue with Flo — same prefix, different (expired) token.

**Fix pattern:**
```bash
# From Jarvis, push fresh PATs to agent
ssh root@<AGENT_IP> 'python3 << PY
import json
p = "/root/.openclaw-data/openclaw-home/openclaw.json"
with open(p) as f: cfg = json.load(f)
cfg["env"]["vars"]["GITHUB_PAT"] = "<new-pat>"
cfg["env"]["vars"]["SUPABASE_PAT"] = "<new-pat>"
with open(p, "w") as f: json.dump(cfg, f, indent=2)
PY
docker restart openclaw-<name>'
```

### Env Var Scope

- `env.vars` values are injected into the **agent session exec context** (when the agent runs `exec` tool commands)
- They are NOT injected into the container's OS environment
- `docker exec openclaw-<name> env | grep GITHUB_PAT` will show nothing — this is expected
- The agent reads them from `openclaw.json` at runtime

---

## 9. Skills Installation

Copy skills from Jarvis workspace:

```bash
JARVIS_WS=/home/node/.openclaw/workspace
AGENT_WS=/root/.openclaw-data/openclaw-home/workspace

# From Jarvis VPS (or via SSH)
scp -r -i $JARVIS_WS/.ssh/id_ed25519 \
  $JARVIS_WS/skills/{fal-image,browserbase,composio-oauth,council,pdf-to-markdown} \
  root@<AGENT_IP>:$AGENT_WS/skills/
```

### Required Skills (all agents)

| Skill | Purpose |
|-------|---------|
| `fal-image` | Image generation/editing |
| `browserbase` | JS-heavy web scraping |
| `composio-oauth` | OAuth integrations |
| `council` | Multi-model expert panel |
| `pdf-to-markdown` | PDF text extraction |

### Optional Skills (per agent role)

| Skill | For |
|-------|-----|
| `hermes` | SEO content pipeline (marketing agents) |
| `x-reader` | X/Twitter reading |
| `trip-planner` | Travel planning (personal agents) |
| `flight-checkin` | Flight automation |
| `fathom` | Meeting transcripts |

### Agent-Specific Skill Scoping

Not every agent needs every skill. Strip non-relevant skills to reduce context size:
- **Flo (app dev):** fal-image, browserbase, composio-oauth, council, pdf-to-markdown
- **Atlas (GTM):** fal-image, browserbase, composio-oauth, council, pdf-to-markdown, hermes
- **Neo (community):** fal-image, browserbase, x-reader, pdf-to-markdown

---

## 10. Cody CLI (Coding Agent)

```bash
ssh root@<AGENT_IP>

# Install inside container
docker exec openclaw-<name> bash -c '
  mkdir -p /home/node/.tools
  cd /home/node/.tools
  npm init -y
  npm install @openai/codex@0.104.0
  echo "Codex installed: $(./node_modules/.bin/codex --version)"
'
```

### Codex Auth

Codex auth lives at `~/.codex/auth.json` INSIDE the container. It gets wiped on `docker compose --force-recreate`. Create a persistent backup:

```bash
# After authenticating Codex, backup the auth file
docker exec openclaw-<name> cat /home/node/.codex/auth.json > \
  /root/.openclaw-data/codex-auth-backup.json

# Restore script (run after container recreate)
docker cp /root/.openclaw-data/codex-auth-backup.json \
  openclaw-<name>:/home/node/.codex/auth.json
```

### Cody Wrapper Script

Create at `<workspace>/scripts/cody.sh`:

```bash
#!/bin/bash
TASK="$1"
WORKDIR="${2:-/tmp/cody-work}"
/home/node/.tools/node_modules/.bin/codex --model gpt-5.4-codex --approval-mode full-auto "$TASK"
```

---

## 11. Workspace Files

### Core Files (copy from Jarvis, then customize)

| File | Purpose | Customize? |
|------|---------|-----------|
| `SOUL.md` | Agent personality & character | ✅ Per agent |
| `IDENTITY.md` | Name, role, emoji | ✅ Per agent |
| `USER.md` | About Vijay | ❌ Same for all |
| `AGENTS.md` | Operating playbook | ✅ Strip irrelevant sections |
| `PRINCIPLES.md` | Decision framework | ❌ Same for all |
| `MEMORY.md` | Long-term memory | ✅ Start fresh or seed relevant parts |
| `HEARTBEAT.md` | Heartbeat checks | ✅ Per agent (only relevant checks) |

### Per-Agent Customization

**SOUL.md:** Change name, role description, scope. Example for Flo:
```markdown
## Identity
I'm Flo — AEO Engine's app development agent. I live in Slack and handle
code investigations, bug fixes, and feature builds for app-aeoengine.
```

**AGENTS.md:** Remove sections the agent doesn't need:
- Flo: Remove daily briefs, email monitoring, personal tasks, proactive routines
- Atlas: Remove personal tasks, WhatsApp rules, most heartbeat checks
- Keep: Sub-agent waterfall, context budget guard, safety rules

**HEARTBEAT.md:** Only include checks the agent can actually run:
- Flo: Edge function monitor, cron health (app only)
- Atlas: Edge function monitor (GTM only)
- Remove: Stripe, auth watchdog, surprise me, idle builder

### Knowledge Base Files (agent-specific)

Create domain knowledge files so the agent can "figure it out":

```bash
# Example: AEO-KNOWLEDGE.md for Flo
# Contains: DB schema, edge function list, known issues, query patterns
```

---

## 12. Supermemory Plugin

```bash
ssh root@<AGENT_IP>

# Install plugin
docker exec openclaw-<name> bash -c '
  mkdir -p /home/node/.openclaw/extensions/openclaw-supermemory
  cd /home/node/.openclaw/extensions
  # Copy from Jarvis or download
'

# Or copy from Jarvis
scp -r -i ~/.openclaw/workspace/.ssh/id_ed25519 \
  root@<JARVIS_IP>:/root/.openclaw-data/openclaw-home/extensions/openclaw-supermemory \
  root@<AGENT_IP>:/root/.openclaw-data/openclaw-home/extensions/
```

Add to `openclaw.json`:

```json
{
  "plugins": {
    "allow": ["openclaw-supermemory"]
  }
}
```

### ⚠️ Supermemory Container Tag

Each agent should use a **unique container tag** to avoid cross-contaminating memories:

```json
{
  "plugins": {
    "entries": {
      "openclaw-supermemory": {
        "containerTag": "<agent-name>_vijay"
      }
    }
  }
}
```

---

## 13. Verification Checklist

Run through this after setup:

```bash
AGENT_IP=<IP>
CONTAINER=openclaw-<name>

# 1. Container healthy
ssh root@$AGENT_IP "docker ps | grep $CONTAINER"
# Expected: Up X minutes (healthy)

# 2. No config errors in logs
ssh root@$AGENT_IP "docker logs --tail 20 $CONTAINER 2>&1 | grep -iE 'error|Problem'"
# Expected: No config validation errors

# 3. Channel connected
ssh root@$AGENT_IP "docker logs --tail 20 $CONTAINER 2>&1 | grep -iE 'connected|starting provider'"
# Expected: "socket mode connected" (Slack) or "starting provider" (Telegram/Discord)

# 4. Model resolves
ssh root@$AGENT_IP "docker logs --tail 20 $CONTAINER 2>&1 | grep 'agent model'"
# Expected: "agent model: anthropic-apikey/claude-sonnet-4-6"

# 5. No token mismatch
ssh root@$AGENT_IP "docker logs --since 60s $CONTAINER 2>&1 | grep token_mismatch"
# Expected: No output

# 6. GitHub PAT works
ssh root@$AGENT_IP "docker exec $CONTAINER node -e \"
const fs = require('fs');
const cfg = JSON.parse(fs.readFileSync('/home/node/.openclaw/openclaw.json','utf8'));
fetch('https://api.github.com/user', {headers: {'Authorization': 'token ' + cfg.env.vars.GITHUB_PAT}})
  .then(r => console.log('GitHub:', r.status));
\""
# Expected: GitHub: 200

# 7. Supabase PAT works
ssh root@$AGENT_IP "docker exec $CONTAINER node -e \"
const fs = require('fs');
const cfg = JSON.parse(fs.readFileSync('/home/node/.openclaw/openclaw.json','utf8'));
fetch('https://api.supabase.com/v1/projects', {headers: {'Authorization': 'Bearer ' + cfg.env.vars.SUPABASE_PAT}})
  .then(r => console.log('Supabase:', r.status));
\""
# Expected: Supabase: 200

# 8. Send test message via channel and verify response
# Slack: @Agent <name> hello
# Telegram: /start or any message to bot
# Discord: @bot hello
```

---

## 14. Known Issues & Fixes

### Gateway Token Mismatch (Sub-agents fail)

**Symptom:** `token_mismatch` in logs, sub-agent spawning broken
**Cause:** Multiple `docker compose restart` cycles desync PID 1 (session) and PID 15 (gateway) internal tokens
**Fix:** Full stop + start (NOT restart):
```bash
docker stop openclaw-<name> && docker start openclaw-<name>
```

### Models "Unknown" Despite Being in Config

**Symptom:** `Unknown model: anthropic-apikey/claude-sonnet-4-6`
**Cause:** Missing `models.providers` section — model names exist but no API routing info
**Fix:** Add full `models.providers` block (Section 6)

### Slack Events Not Reaching Agent

**Symptom:** Socket connected, no events processed, no errors
**Cause:** Missing `chat:write` scope on Slack bot — OpenClaw silently drops events it can't respond to
**Fix:** Add `chat:write` scope in Slack dashboard → reinstall app → update bot token

### Slack Config Validation Error

**Symptom:** `dmPolicy="open" requires allowFrom to include "*"`
**Fix:** Add `"allowFrom": ["*"]` to Slack channel config

### Session File Bloat

**Symptom:** Slow startup, high memory usage, sluggish responses
**Cause:** Hundreds of old cron/sub-agent session .jsonl files loaded into context
**Fix:**
```bash
# Delete already-deleted session markers
rm -f /root/.openclaw-data/openclaw-home/agents/main/sessions/*.deleted.*

# Nuclear: delete ALL old sessions (keeps main session)
# WARNING: loses conversation history
ls -t /root/.openclaw-data/openclaw-home/agents/main/sessions/*.jsonl | tail -n +5 | xargs rm -f
```

### PATs "Working" But Actually Expired

**Symptom:** PAT prefix matches Jarvis but API returns 401
**Cause:** PAT was copied at setup time, Jarvis later rotated it, agent kept stale value
**Fix:** Compare MD5 hashes, push fresh PATs from Jarvis (see Section 8)

### Container Doesn't Start After Config Change

**Symptom:** Container exits immediately or health check fails
**Cause:** Invalid JSON in openclaw.json (trailing comma, wrong key)
**Fix:** Validate JSON before restarting:
```bash
python3 -c "import json; json.load(open('/root/.openclaw-data/openclaw-home/openclaw.json'))"
```

### Agent Thinks It's On Jarvis VPS

**Symptom:** Agent asks to restart `openclaw-openclaw-gateway-1` (Jarvis's container)
**Cause:** Workspace files copied from Jarvis contain Jarvis-specific references
**Fix:** Update IDENTITY.md, SOUL.md, and any VPS-specific references in workspace files

---

## 15. Agent VPS Registry

| Agent | VPS IP | Container | Channel | Scope |
|-------|--------|-----------|---------|-------|
| Jarvis | 46.225.171.134 | openclaw-openclaw-gateway-1 | WhatsApp + Telegram | Everything |
| Flo | 65.21.145.116 | openclaw-flo | Slack | app-aeoengine only |
| Atlas | 77.42.80.174 | openclaw-atlas | Telegram | GTM Engine |
| Neo | 89.167.42.92 | openclaw-neo | Discord | Community |

### SSH Access Pattern

All agents accessible from Jarvis:
```bash
ssh -i /home/node/.openclaw/workspace/.ssh/id_ed25519 root@<IP>
```

---

## Quick Start Checklist

For the impatient — minimum viable OpenClaw agent:

1. [ ] Provision Hetzner VPS (cx32, Ubuntu 24.04)
2. [ ] Install Docker + clone OpenClaw + build image
3. [ ] Create `.env` with gateway token
4. [ ] Create `openclaw.json` with:
   - gateway auth config
   - agents.defaults.model (primary + fallbacks)
   - **models.providers** (all 6 providers)
   - channel config (Slack/Telegram/Discord)
   - env.vars (API keys, PATs)
5. [ ] `docker compose up -d`
6. [ ] Verify: healthy container, channel connected, model resolves, no errors
7. [ ] Send test message
8. [ ] Copy skills + workspace files from Jarvis
9. [ ] Set up SSH access from Jarvis for unbricking
10. [ ] Add to Agent VPS Registry in Jarvis's MEMORY.md
