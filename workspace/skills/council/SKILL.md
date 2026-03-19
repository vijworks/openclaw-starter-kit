---
name: council
description: Spawn a multi-model council of expert sub-agents to review, critique, and improve any output or system. Uses parallel review with adversarial scoring. Triggers on "council review", "expert panel", "multi-agent review", "council audit".
---

# Council — Multi-Agent Expert Panel

Spawn parallel sub-agents as expert reviewers. Each agent gets a persona, reviews the same input, scores 0-100, and provides actionable feedback. The orchestrator synthesizes all feedback and iterates until the threshold is met.

## Architecture

```
Orchestrator (main session)
    │
    ├── Spawn Agent 1 (Model A, Persona: "Systems Architect")
    ├── Spawn Agent 2 (Model B, Persona: "Operations Auditor")  
    ├── Spawn Agent 3 (Model C, Persona: "Efficiency Expert")
    └── Spawn Agent 4 (Model D, Persona: "Security Reviewer")
    │
    ▼
Collect all reviews → Synthesize → Score
    │
    ├── Score ≥ threshold → DONE, deliver final report
    └── Score < threshold → Revise and re-submit to council
```

## Usage

### 1. Define Council Members
Each member needs:
- **persona**: Role/expertise (e.g., "Senior Copywriter", "Conversion Expert")
- **model**: Which model to use (diversity = better results)
- **focus**: What to evaluate (e.g., "clarity", "conversion", "brand voice")

### 2. Spawn via sessions_spawn
```
sessions_spawn({
  task: "<persona prompt + review instructions + input>",
  model: "<model>",
  mode: "run",
  runTimeoutSeconds: 180
})
```

### 3. Collect & Synthesize
Wait for all council members to complete (push-based, no polling).
Synthesize findings into:
- Combined score (weighted average)
- Top issues (ranked by severity)
- Actionable recommendations
- Consensus vs. disagreements

### 4. Iterate if Needed
If combined score < threshold, revise and re-submit.
Max 3 iterations to prevent infinite loops.

## Available Models (6-model roster)
1. `anthropic/claude-opus-4-6` — deepest reasoning, best for strategy/architecture
2. `anthropic/claude-sonnet-4-6` — fast + sharp, best for operations/process
3. `zai-glm/glm-5` — strong agentic reasoning, best for systems/implementation
4. `openai-fallback/gpt-5.4` — excellent at analysis/synthesis
5. `kimi-proxy/kimi-k2-thinking-turbo` — free, good for efficiency/cost analysis
6. `gemini/gemini-3.1-pro-preview` — 1M context, best for security/broad review

## Default Council Presets

### Copy Review Council (4 members)
- Copy Chief (Claude Opus) — clarity, flow, persuasion, strategy
- Conversion Expert (GPT-5.4) — CTA strength, objection handling, A/B patterns
- Brand Voice Guardian (GLM-5) — tone consistency, brand alignment
- UX Writer (Gemini 3.1 Pro) — scannability, cognitive load, accessibility

### System Audit Council (6 members, 3 waves of 2)
- Wave 1: Systems Architect (GLM-5) + Operations Auditor (Claude Sonnet)
- Wave 2: Efficiency Expert (Kimi K2) + Security Reviewer (Gemini 3.1 Pro)
- Wave 3: Strategic Advisor (Claude Opus) + Technical Analyst (GPT-5.4)

### Code Review Council (4 members)
- Senior Engineer (Claude Opus) — architecture, patterns, scalability
- QA Lead (GPT-5.4) — edge cases, error handling, testing
- Performance Engineer (GLM-5) — bottlenecks, memory, latency
- Security Auditor (Gemini 3.1 Pro) — injection, auth, data exposure

## Scoring Format (required from each council member)

```
## Score: XX/100

## Top Issues (ranked)
1. [CRITICAL/HIGH/MEDIUM/LOW] Issue description
   - Current state: ...
   - Recommended fix: ...
   - Impact: ...

## Strengths
- ...

## Summary
One paragraph synthesis.
```

## Rules
- Max 6 council members per run (full roster)
- Max 2 spawned in parallel (AGENTS.md constraint)
- Spawn in waves of 2 to respect concurrency limits
- Each member gets 180s timeout
- Never poll for completion — push-based only
- Council members MUST NOT make changes — review only
- Orchestrator applies approved changes after synthesis
- Use model diversity — never run 2 members on the same model
- Always include GPT-5.4 and/or Opus for high-stakes reviews
- Gemini = gemini-3.1-pro-preview (NEVER downgrade to flash)
