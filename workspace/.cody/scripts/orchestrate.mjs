#!/usr/bin/env node
/**
 * Cody Pipeline Orchestrator
 * 
 * Manages the plan → review → approve → build → verify pipeline.
 * Called by the orchestrating agent for each stage.
 * 
 * Usage:
 *   node orchestrate.mjs plan --task "description" --project /path/to/repo
 *   node orchestrate.mjs review --project /path/to/repo
 *   node orchestrate.mjs approve --decision approve --project /path/to/repo
 *   node orchestrate.mjs build --project /path/to/repo
 *   node orchestrate.mjs verify --project /path/to/repo
 *   node orchestrate.mjs fix --project /path/to/repo
 *   node orchestrate.mjs qc --project /path/to/repo
 *   node orchestrate.mjs merge --project /path/to/repo
 *   node orchestrate.mjs status --project /path/to/repo
 * 
 * Each stage reads/writes state to .cody/state/pipeline.json.
 * The agent handles approval gate + QC review + merge gate conversationally.
 * 
 * Full pipeline:
 *   PLAN (Gemini) → REVIEW (Agent/Opus) → APPROVE (Human) → 
 *   BUILD (Codex) → VERIFY (Codex) → QC (Agent/Opus diff review) → 
 *   MERGE (Human approval) → DONE
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync, unlinkSync } from 'fs';
import { executeStructuredReview } from './reviewer.mjs';
import { join, relative, extname } from 'path';

function slugify(str) {
  return (str || 'default').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'default';
}
import { exec as _exec } from 'child_process';

const CODY_HOME = '/home/node/.openclaw/workspace/.cody';
const CODEX_BIN = '/home/node/.openclaw/workspace/.tools/node_modules/.bin/codex';
const KIMI_BIN = `${process.env.HOME}/.local/bin/kimi`;
const GEMINI_SCRIPT = join(CODY_HOME, 'scripts/gemini.mjs');
const PIPELINE_CONFIG_FILE = join(CODY_HOME, 'config', 'pipeline.json');
const REPO_CONFIG_FILE = join(CODY_HOME, 'config', 'repos.json');
const DEFAULT_PIPELINE_CONFIG = {
  codex: { buildModel: 'gpt-5.4' },
  review: {
    primary: { provider: 'anthropic-proxy', model: 'claude-sonnet-4-6' },
    fallbacks: [
      { provider: 'kimi-cli', model: 'kimi-k2.5-thinking' },
      { provider: 'gemini-api', model: 'gemini-3.1-pro-preview' },
    ],
  },
  qc: {
    primary: { provider: 'anthropic-proxy', model: 'claude-sonnet-4-6' },
    fallbacks: [{ provider: 'kimi-cli', model: 'kimi-k2.5-thinking' }],
  },
  anthropicProxy: { url: 'http://127.0.0.1:3456/v1/messages' },
};
const PIPELINE_CONFIG = loadPipelineConfig();
const CODEX_MODEL = PIPELINE_CONFIG.codex?.buildModel || DEFAULT_PIPELINE_CONFIG.codex.buildModel;
const FAILURE_TYPES = new Set([
  'AUTH_FAILURE',
  'RATE_LIMIT',
  'TIMEOUT',
  'MODEL_FAILURE',
  'VERIFY_FAILURE',
  'QC_FAILURE',
  'MERGE_BLOCKED',
  'MANUAL_VALIDATION_REQUIRED',
]);
const SAFE_VERIFICATION_OUTPUTS = new Set([
  'SAFE_TO_MERGE',
  'SAFE_TO_PREVIEW_ONLY',
  'MANUAL_LIVE_VALIDATION_REQUIRED',
  'BLOCKED',
]);

// ── Async exec wrapper ────────────────────────────────────
// Replaces all execSync/spawnSync calls. Default timeout: 15s.
// On timeout: kills the child process and logs a warning — never blocks.
const DEFAULT_EXEC_TIMEOUT_MS = 15_000;

function execAsync(cmd, opts = {}) {
  const timeoutMs = opts.timeout ?? DEFAULT_EXEC_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = _exec(cmd, {
      encoding: 'utf-8',
      maxBuffer: opts.maxBuffer ?? 50 * 1024 * 1024,
      shell: opts.shell ?? '/bin/sh',
      cwd: opts.cwd,
      env: opts.env,
    }, (err, stdout) => {
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(stdout ?? '');
    });

    const timer = setTimeout(() => {
      const msg = `⚠️  exec timeout after ${timeoutMs}ms — killing: ${cmd.slice(0, 100)}`;
      console.error(msg);
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(msg));
    }, timeoutMs);
  });
}

// Safely remove a temp file without spawning a subprocess
function removeTempFile(path) {
  try { unlinkSync(path); } catch {}
}

function loadPipelineConfig() {
  if (!existsSync(PIPELINE_CONFIG_FILE)) return DEFAULT_PIPELINE_CONFIG;
  try {
    const parsed = JSON.parse(readFileSync(PIPELINE_CONFIG_FILE, 'utf-8'));
    return {
      ...DEFAULT_PIPELINE_CONFIG,
      ...parsed,
      codex: { ...DEFAULT_PIPELINE_CONFIG.codex, ...(parsed.codex || {}) },
      review: {
        ...DEFAULT_PIPELINE_CONFIG.review,
        ...(parsed.review || {}),
        primary: { ...DEFAULT_PIPELINE_CONFIG.review.primary, ...(parsed.review?.primary || {}) },
        fallbacks: parsed.review?.fallbacks || DEFAULT_PIPELINE_CONFIG.review.fallbacks,
      },
      qc: {
        ...DEFAULT_PIPELINE_CONFIG.qc,
        ...(parsed.qc || {}),
        primary: { ...DEFAULT_PIPELINE_CONFIG.qc.primary, ...(parsed.qc?.primary || {}) },
        fallbacks: parsed.qc?.fallbacks || DEFAULT_PIPELINE_CONFIG.qc.fallbacks,
      },
      anthropicProxy: { ...DEFAULT_PIPELINE_CONFIG.anthropicProxy, ...(parsed.anthropicProxy || {}) },
    };
  } catch (err) {
    console.error(`⚠️  Failed to read pipeline config (${PIPELINE_CONFIG_FILE}): ${err.message}`);
    return DEFAULT_PIPELINE_CONFIG;
  }
}

function loadRepoConfig() {
  if (!existsSync(REPO_CONFIG_FILE)) return { families: [] };
  try { return JSON.parse(readFileSync(REPO_CONFIG_FILE, 'utf-8')); } catch { return { families: [] }; }
}

const REPO_CONFIG = loadRepoConfig();

function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function classifyFailure(err, stage = 'MODEL_FAILURE') {
  const text = summarizeText(err?.message || err, 240);
  if (/401|403|auth|unauthorized|forbidden/i.test(text)) return 'AUTH_FAILURE';
  if (/429|rate limit/i.test(text)) return 'RATE_LIMIT';
  if (/timeout|timed out|ETIMEDOUT/i.test(text)) return 'TIMEOUT';
  if (/manual validation/i.test(text)) return 'MANUAL_VALIDATION_REQUIRED';
  return FAILURE_TYPES.has(stage) ? stage : 'MODEL_FAILURE';
}

function detectRepoFamily(workdir) {
  const families = REPO_CONFIG.families || [];
  const packagePath = join(workdir, 'package.json');
  let repoName = '';
  if (existsSync(packagePath)) {
    try { repoName = JSON.parse(readFileSync(packagePath, 'utf-8')).name || ''; } catch {}
  }
  for (const family of families) {
    const pathMatch = (family.match?.paths || []).some((p) => workdir.startsWith(p));
    const repoMatch = (family.match?.repoNames || []).includes(repoName);
    if (pathMatch || repoMatch) return family;
  }
  return null;
}

function summarizeText(text, maxLen = 500) {
  if (!text) return '';
  const normalized = String(text).replace(/\s+/g, ' ').trim();
  return normalized.length <= maxLen ? normalized : `${normalized.slice(0, maxLen - 1)}…`;
}

function extractJsonObject(text) {
  if (!text) return null;
  const trimmed = String(text).trim();
  const directCandidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) directCandidates.push(fenced[1].trim());
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end !== -1 && end > start) directCandidates.push(trimmed.slice(start, end + 1));

  for (const candidate of directCandidates) {
    try { return JSON.parse(candidate); } catch {}
  }
  return null;
}

function normalizeSeverity(value, fallback = 'medium') {
  const normalized = String(value || fallback).trim().toLowerCase();
  return ['critical', 'high', 'medium', 'low'].includes(normalized) ? normalized : fallback;
}

function normalizeVerdict(value) {
  const normalized = String(value || '').trim().toUpperCase();
  return ['PASS', 'FAIL'].includes(normalized) ? normalized : 'FAIL';
}

function normalizeIssue(issue, defaults = {}) {
  return {
    severity: normalizeSeverity(issue?.severity, defaults.severity || 'medium'),
    section: issue?.section || defaults.section || 'general',
    title: issue?.title || defaults.title || 'Untitled issue',
    problem: issue?.problem || issue?.description || defaults.problem || 'No problem statement provided.',
    fixRequired: issue?.fixRequired !== false,
    recommendedAction: issue?.recommendedAction || issue?.fix || defaults.recommendedAction || '',
    file: issue?.file || null,
    line: Number.isInteger(issue?.line) ? issue.line : null,
  };
}

function normalizeStructuredReviewResult(raw, mode, meta = {}) {
  const parsed = typeof raw === 'string' ? extractJsonObject(raw) : raw;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`Provider returned non-JSON ${mode} output`);
  }

  const issues = Array.isArray(parsed.issues) ? parsed.issues.map((issue) => normalizeIssue(issue)) : [];
  const blockers = Array.isArray(parsed.blockers)
    ? parsed.blockers.map((item) => String(item).trim()).filter(Boolean)
    : [];

  return {
    mode,
    verdict: blockers.length ? 'FAIL' : normalizeVerdict(parsed.verdict || 'PASS'),
    summary: parsed.summary || parsed.notes || `${mode.toUpperCase()} completed.`,
    issues,
    blockers,
    mergeRecommendation: parsed.mergeRecommendation ? normalizeMergeRecommendation(parsed.mergeRecommendation) : null,
    recommendedActions: Array.isArray(parsed.recommendedActions)
      ? parsed.recommendedActions.map((item) => String(item).trim()).filter(Boolean)
      : [],
    provider: meta.provider || parsed.provider || 'unknown',
    model: meta.model || parsed.model || 'unknown',
    fallbackUsed: !!meta.fallbackUsed,
    rawText: typeof raw === 'string' ? raw : JSON.stringify(raw),
    completedAt: new Date().toISOString(),
  };
}

function normalizeMergeRecommendation(value) {
  const normalized = String(value || '').trim().toUpperCase();
  return ['MERGE', 'FIX_FIRST', 'BLOCK'].includes(normalized) ? normalized : 'BLOCK';
}

function buildReviewSchemaInstructions(mode) {
  if (mode === 'plan-review') {
    return `Return exactly one valid JSON object and nothing else. Schema:\n{\n  "verdict": "PASS" | "FAIL",\n  "summary": "string",\n  "issues": [\n    {\n      "severity": "critical" | "high" | "medium" | "low",\n      "section": "architecture" | "code_quality" | "tests" | "performance" | "security" | "general",\n      "title": "string",\n      "problem": "string",\n      "fixRequired": true | false,\n      "recommendedAction": "string"\n    }\n  ],\n  "blockers": ["string"],\n  "recommendedActions": ["string"]\n}\nRules: be concise, skeptical, and deterministic. If any blocker exists, verdict must be FAIL.`;
  }

  return `Return exactly one valid JSON object and nothing else. Schema:\n{\n  "verdict": "PASS" | "FAIL",\n  "summary": "string",\n  "issues": [\n    {\n      "severity": "critical" | "high" | "medium" | "low",\n      "section": "plan_compliance" | "security" | "debug_artifacts" | "error_handling" | "edge_cases" | "code_quality" | "regressions" | "dependencies" | "general",\n      "title": "string",\n      "problem": "string",\n      "fixRequired": true | false,\n      "recommendedAction": "string",\n      "file": "path or null",\n      "line": 123\n    }\n  ],\n  "blockers": ["string"],\n  "recommendedActions": ["string"],\n  "mergeRecommendation": "MERGE" | "FIX_FIRST" | "BLOCK"\n}\nRules: verdict PASS only if mergeRecommendation is MERGE and blockers is empty.`;
}

function getVerificationTierLabel(value) {
  const normalized = String(value || '').trim().toUpperCase();
  if (SAFE_VERIFICATION_OUTPUTS.has(normalized)) return normalized;
  return 'BLOCKED';
}

function collectStructuredBlockers(result) {
  if (!result || typeof result !== 'object') return [];
  return Array.isArray(result.blockers) ? result.blockers.filter(Boolean) : [];
}

function computeMergeGate(state) {
  const blockers = [];
  const reviewPass = state.reviewResult?.verdict === 'PASS';
  const qcPass = state.qcResult?.verdict === 'PASS';
  const verifyPass = state.verifyResultJson?.verdict === 'PASS';
  const mergeApprovalRecorded = !!state.mergeApproval?.approvedAt;

  if (!reviewPass) blockers.push('review not passed');
  if (!qcPass) blockers.push('qc not passed');
  if (!verifyPass) blockers.push('verification not passed');
  if (!mergeApprovalRecorded) blockers.push('merge approval not recorded');
  if (state.qcResult?.mergeRecommendation && state.qcResult.mergeRecommendation !== 'MERGE') {
    blockers.push(`qc recommends ${state.qcResult.mergeRecommendation}`);
  }

  blockers.push(...collectStructuredBlockers(state.reviewResult));
  blockers.push(...collectStructuredBlockers(state.qcResult));
  blockers.push(...collectStructuredBlockers(state.verifyResultJson));

  const uniqueBlockers = [...new Set(blockers.filter(Boolean))];
  const verificationTier = getVerificationTierLabel(state.verifyResultJson?.status);

  let status = 'BLOCKED';
  let mergeAllowed = false;

  if (!uniqueBlockers.length) {
    if (verificationTier === 'SAFE_TO_MERGE') {
      status = 'SAFE_TO_MERGE';
      mergeAllowed = true;
    } else if (verificationTier === 'SAFE_TO_PREVIEW_ONLY') {
      status = 'SAFE_TO_PREVIEW_ONLY';
    } else if (verificationTier === 'MANUAL_LIVE_VALIDATION_REQUIRED') {
      status = 'MANUAL_LIVE_VALIDATION_REQUIRED';
    }
  }

  return {
    status,
    verificationTier,
    mergeAllowed,
    blockers: uniqueBlockers,
    approvalRecorded: mergeApprovalRecorded,
    reviewPassed: reviewPass,
    qcPassed: qcPass,
    verifyPassed: verifyPass,
    updatedAt: new Date().toISOString(),
  };
}

function refreshGateState(state) {
  state.mergeGate = computeMergeGate(state);
  return state;
}

// Parse args
const stage = process.argv[2];
const args = process.argv.slice(3);
const getArg = (name) => {
  const idx = args.indexOf(`--${name}`);
  return idx !== -1 ? args[idx + 1] : null;
};

const projectRoot = getArg('project') || process.cwd();
const projectSlug = getArg('name') || null; // for multi-task projects
const stateDir = join(CODY_HOME, 'state');
const runsDir = join(CODY_HOME, 'runs');
const runIdArg = getArg('run-id');
const runId = runIdArg || process.env.CODY_RUN_ID || slugify(projectSlug || getArg('task') || 'default-run');
const runStateDir = join(runsDir, runId);
const stateFile = join(runStateDir, 'pipeline.json');
const stateIndexFile = join(stateDir, 'current-run.json');
const tasksDir = join(CODY_HOME, 'tasks');
const logsDir = join(CODY_HOME, 'logs');
const projectsDir = join(CODY_HOME, 'projects');
const projectsFile = join(CODY_HOME, 'projects.md');

// Ensure dirs exist
[stateDir, runsDir, runStateDir, tasksDir, join(tasksDir, 'archive'), 
 join(logsDir, 'plan_history'), join(logsDir, 'review_history'), join(logsDir, 'build_history')]
  .forEach(d => mkdirSync(d, { recursive: true }));

// ── State Management ──────────────────────────────────────
function loadState() {
  if (existsSync(stateFile)) return JSON.parse(readFileSync(stateFile, 'utf-8'));
  return { stage: 'idle', history: [], runId };
}

function saveState(state) {
  state.updatedAt = new Date().toISOString();
  state.runId = runId;
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
  writeFileSync(stateIndexFile, JSON.stringify({ runId, stateFile, updatedAt: state.updatedAt }, null, 2));
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

// ── Context Gathering ─────────────────────────────────────
function gatherCodebaseContext(root, maxDepth = 3) {
  const lines = [];
  const ignores = new Set(['node_modules', '.git', '.next', 'dist', 'build', '__pycache__', '.cody', 'venv', '.venv']);
  
  function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try { entries = readdirSync(dir); } catch { return; }
    for (const entry of entries.sort()) {
      if (ignores.has(entry) || entry.startsWith('.')) continue;
      const full = join(dir, entry);
      let stat;
      try { stat = statSync(full); } catch { continue; }
      const rel = relative(root, full);
      const indent = '  '.repeat(depth);
      if (stat.isDirectory()) {
        lines.push(`${indent}${rel}/`);
        walk(full, depth + 1);
      } else {
        const size = stat.size > 1024 ? `${(stat.size / 1024).toFixed(0)}KB` : `${stat.size}B`;
        lines.push(`${indent}${rel} (${size})`);
      }
    }
  }
  
  walk(root, 0);
  
  // Also read key files for context
  const keyFiles = ['package.json', 'requirements.txt', 'Cargo.toml', 'go.mod', 'README.md', 'pyproject.toml'];
  const keyContents = [];
  for (const f of keyFiles) {
    const p = join(root, f);
    if (existsSync(p)) {
      const content = readFileSync(p, 'utf-8').slice(0, 2000);
      keyContents.push(`--- ${f} ---\n${content}`);
    }
  }
  
  return `## File Tree\n\`\`\`\n${lines.join('\n')}\n\`\`\`\n\n## Key Files\n${keyContents.join('\n\n') || 'None found'}`;
}

function readFileOr(path, fallback = '[Not found]') {
  return existsSync(path) ? readFileSync(path, 'utf-8') : fallback;
}

function loadPrompt(name, vars) {
  let template = readFileSync(join(CODY_HOME, 'prompts', name), 'utf-8');
  for (const [key, val] of Object.entries(vars)) {
    template = template.replaceAll(`{{${key}}}`, val);
  }
  return template;
}

function archive(type, content) {
  const dir = join(logsDir, `${type}_history`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${timestamp()}.md`), content);
}

// ── Gemini Call ───────────────────────────────────────────
async function callGemini(prompt, { temperature = 0.3, maxTokens = 16000 } = {}) {
  const tmpFile = `/tmp/cody-prompt-${Date.now()}.md`;
  writeFileSync(tmpFile, prompt);
  
  try {
    const result = await execAsync(
      `node ${GEMINI_SCRIPT} --file "${tmpFile}" --temperature ${temperature} --max-tokens ${maxTokens}`,
      { maxBuffer: 50 * 1024 * 1024, timeout: 600_000 }
    );
    return result;
  } finally {
    removeTempFile(tmpFile);
  }
}

// ── Innovation Check ──────────────────────────────────────
async function runInnovationCheck(plan) {
  try {
    console.error('💡 INNOVATION CHECK — asking Gemini for the boldest addition...');
    const innovationPrompt = `You are reviewing a software development plan. After carefully reading it, identify the single most impactful, innovative, and useful addition that could be made to this plan. One suggestion only — specific, concrete, and implementable. No padding, no lists, no preamble.

The plan:

${plan}

What is the single smartest, most radically innovative, and most valuable addition you could make to this plan?`;

    const suggestion = await callGemini(innovationPrompt, { temperature: 0.7, maxTokens: 1000 });
    return suggestion.trim();
  } catch (err) {
    console.error(`⚠️  Innovation check failed (non-fatal): ${err.message}`);
    return null;
  }
}

// ── Git Operations ────────────────────────────────────────
async function gitExec(cmd, workdir) {
  return (await execAsync(cmd, { cwd: workdir, timeout: 30_000 })).trim();
}

async function createFeatureBranch(workdir, taskName) {
  const slug = taskName.slice(0, 40).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+$/, '');
  const ts = new Date().toISOString().slice(5, 10).replace('-', '');
  const branch = `cody/${ts}-${slug}`;
  
  const defaultBranch = (await gitExec('git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null || echo refs/remotes/origin/main', workdir))
    .replace('refs/remotes/origin/', '');
  
  await gitExec(`git checkout ${defaultBranch}`, workdir);
  await gitExec('git pull --ff-only 2>/dev/null || true', workdir);
  await gitExec(`git checkout -B ${branch}`, workdir);
  
  return { branch, defaultBranch };
}

async function commitAndPush(workdir, branch, message) {
  await gitExec('git add -A', workdir);
  const status = await gitExec('git status --porcelain', workdir);
  if (!status) return { pushed: false, reason: 'No changes to commit' };
  
  await gitExec(`git commit -m "${message.replace(/"/g, '\\"')}"`, workdir);
  await gitExec(`git push origin ${branch}`, workdir);
  
  const diffStat = await gitExec(`git diff --stat origin/${(await gitExec('git symbolic-ref refs/remotes/origin/HEAD', workdir)).replace('refs/remotes/origin/', '')}...${branch}`, workdir);
  return { pushed: true, diffStat };
}

async function getDiff(workdir, branch) {
  const defaultBranch = (await gitExec('git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null || echo refs/remotes/origin/main', workdir))
    .replace('refs/remotes/origin/', '');
  
  const diff = await gitExec(`git diff ${defaultBranch}...${branch}`, workdir);
  const stat = await gitExec(`git diff --stat ${defaultBranch}...${branch}`, workdir);
  const log = await gitExec(`git log ${defaultBranch}..${branch} --oneline`, workdir);
  
  return { diff, stat, log, defaultBranch };
}

async function mergeBranch(workdir, branch) {
  const defaultBranch = (await gitExec('git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null || echo refs/remotes/origin/main', workdir))
    .replace('refs/remotes/origin/', '');
  
  await gitExec(`git checkout ${defaultBranch}`, workdir);
  await gitExec('git pull --ff-only', workdir);
  await gitExec(`git merge --no-ff ${branch} -m "Merge ${branch}: Cody pipeline"`, workdir);
  await gitExec(`git push origin ${defaultBranch}`, workdir);
  await gitExec(`git branch -d ${branch}`, workdir);
  await gitExec(`git push origin --delete ${branch} 2>/dev/null || true`, workdir);
  
  return { merged: true, into: defaultBranch };
}

// ── Codex Call (with Kimi CLI fallback) ───────────────────
async function callCodex(prompt, workdir) {
  const tmpFile = `/tmp/cody-build-${Date.now()}.md`;
  writeFileSync(tmpFile, prompt);
  
  try {
    // Try Codex first
    try {
      const result = await execAsync(
        `unset OPENAI_API_KEY && ${CODEX_BIN} exec --full-auto -c 'model="${CODEX_MODEL}"' --cd "${workdir}" "$(cat ${tmpFile})"`,
        { maxBuffer: 50 * 1024 * 1024, timeout: 600_000, shell: '/bin/bash' }
      );
      // Sync codex auth backup after successful run (catches token refreshes)
      try { await execAsync('cp ~/.codex/auth.json /home/node/.openclaw/workspace/.codex-auth/auth.json 2>/dev/null', { shell: '/bin/bash' }); } catch {}
      return result;
    } catch (codexErr) {
      // If Codex fails (auth expired, timeout, etc.), fall back to Kimi CLI
      const isAuthError = codexErr.message?.includes('auth') || codexErr.message?.includes('401') || codexErr.message?.includes('unauthorized');
      const isTimeout = codexErr.killed || codexErr.message?.includes('timeout') || codexErr.message?.includes('ETIMEDOUT');
      const isNotFound = codexErr.message?.includes('ENOENT') || codexErr.message?.includes('not found');
      
      if (isAuthError || isTimeout || isNotFound || codexErr.code) {
        console.error(`⚠️  Codex failed (${isAuthError ? 'auth' : isTimeout ? 'timeout' : 'error'}): ${codexErr.message?.slice(0, 200)}`);
        console.error(`🔄 Falling back to Kimi K2.5 CLI...`);
        
        const kimiResult = await execAsync(
          `export PATH="$HOME/.local/bin:$PATH" && export KIMI_CLI_NO_AUTO_UPDATE=1 && ${KIMI_BIN} --print --prompt "$(cat ${tmpFile})" --final-message-only -w "${workdir}"`,
          { maxBuffer: 50 * 1024 * 1024, timeout: 600_000, shell: '/bin/bash' }
        );
        console.error(`✅ Kimi K2.5 completed the task`);
        return kimiResult;
      }
      
      // Re-throw if it's not a fallback-worthy error
      throw codexErr;
    }
  } finally {
    removeTempFile(tmpFile);
  }
}

// ── Pipeline Stages ───────────────────────────────────────

async function stagePlan() {
  const task = getArg('task');
  if (!task) { console.error('--task required'); process.exit(1); }
  
  console.error(`🧠 PLAN MODE — Gemini 3.1 Pro analyzing task...`);
  
  const context = gatherCodebaseContext(projectRoot);
  const lessons = readFileOr(join(tasksDir, 'lessons.md'));
  const todo = readFileOr(join(tasksDir, 'todo.md'));
  
  const prompt = loadPrompt('01_plan_mode.md', {
    PROJECT_ROOT: projectRoot,
    CODEBASE_CONTEXT: context,
    LESSONS_MD: lessons,
    TODO_MD: todo,
    USER_TASK_DESCRIPTION: task,
  });
  
  const plan = await callGemini(prompt, { temperature: 0.3, maxTokens: 16000 });
  
  writeFileSync(join(tasksDir, 'todo.md'), plan);
  archive('plan', plan);
  
  const state = loadState();
  state.stage = 'planned';
  state.task = task;
  state.project = projectRoot;
  state.plan = plan;
  state.planTimestamp = new Date().toISOString();
  saveState(state);
  
  const innovation = await runInnovationCheck(plan);
  const output = innovation
    ? `${plan}\n\n---\n\n## 💡 Innovation Check\n*"What's the single smartest addition you could make to this plan?"*\n\n${innovation}\n\n> Incorporate this before approving, or say "approve" to proceed as-is.`
    : plan;

  process.stdout.write(output);
}

/**
 * Determines if a plan requires an Opus sub-agent for adversarial review.
 */
function assessReviewComplexity(plan) {
  const reasons = [];

  const taskMatches = (plan.match(/^#### TASK \d+:/gm) || []);
  if (taskMatches.length > 5) reasons.push(`${taskMatches.length} tasks (>5)`);
  if (plan.length > 3000) reasons.push(`plan is ${plan.length} chars (>3000)`);

  const sensitiveKeywords = [
    'auth', 'payment', 'stripe', 'migration', 'rls', 'row level security',
    'security', 'password', 'token', 'secret', 'webhook', 'edge function',
    'database', 'supabase', 'sql', 'schema', 'production', 'billing',
  ];
  const planLower = plan.toLowerCase();
  const foundKeywords = sensitiveKeywords.filter(k => planLower.includes(k));
  if (foundKeywords.length >= 3) reasons.push(`sensitive keywords: ${foundKeywords.slice(0, 5).join(', ')}`);

  return { useOpus: reasons.length > 0, reasons };
}

function parsePackageJson(workdir) {
  const packagePath = join(workdir, 'package.json');
  if (!existsSync(packagePath)) return null;
  try {
    return JSON.parse(readFileSync(packagePath, 'utf-8'));
  } catch {
    return null;
  }
}

function detectNodePackageManager(workdir) {
  if (existsSync(join(workdir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(workdir, 'yarn.lock'))) return 'yarn';
  if (existsSync(join(workdir, 'bun.lockb')) || existsSync(join(workdir, 'bun.lock'))) return 'bun';
  return 'npm';
}

function scriptCommand(manager, scriptName) {
  if (manager === 'npm' && scriptName === 'test') return 'npm test';
  if (manager === 'yarn') return `yarn ${scriptName}`;
  if (manager === 'bun') return `bun run ${scriptName}`;
  return `${manager} run ${scriptName}`;
}

function classifyVerificationCommand(command) {
  const normalized = String(command || '').toLowerCase();
  if (/(^|\s)(test|jest|vitest|pytest|playwright|cypress)(\s|$)/.test(normalized) || /npm test|pnpm test|yarn test|bun test/.test(normalized)) return 'test';
  if (/(^|\s)(build|compile)(\s|$)/.test(normalized)) return 'build';
  if (/tsc|typecheck|check-types/.test(normalized)) return 'typecheck';
  if (/lint|eslint/.test(normalized)) return 'lint';
  return 'other';
}

function isSafeVerificationCommand(command) {
  const normalized = String(command || '').trim().toLowerCase();
  if (!normalized) return false;
  const dangerousTokens = [' rm ', ' sudo ', ' docker ', ' kubectl ', ' ssh ', ' scp ', ' mv ', ' chmod ', ' chown ', ' git push', ' git checkout', ' git merge', ' vercel ', ' deploy', ' publish'];
  if (dangerousTokens.some((token) => ` ${normalized} `.includes(token))) return false;

  return /^(npm|pnpm|yarn|bun|npx|node|pytest|python -m pytest|cargo|go|deno|uv)\b/.test(normalized);
}

function extractPlanCommands(planText) {
  const commands = new Map();
  const regex = /`([^`]+)`/g;
  let match;
  while ((match = regex.exec(planText || '')) !== null) {
    const command = match[1].trim();
    if (!isSafeVerificationCommand(command)) continue;
    const kind = classifyVerificationCommand(command);
    commands.set(command, { command, source: 'plan', kind, meaningful: kind !== 'other' });
  }
  return [...commands.values()];
}

function inferVerificationCommands(workdir, planText) {
  const commands = [];
  const explicit = extractPlanCommands(planText);
  explicit.forEach((entry) => commands.push(entry));

  const packageJson = parsePackageJson(workdir);
  const repoFamily = detectRepoFamily(workdir);
  if (packageJson?.scripts) {
    const manager = detectNodePackageManager(workdir);
    const familyPreference = repoFamily?.verification || [];
    const preferredScripts = familyPreference.length
      ? familyPreference.filter((item) => ['test', 'typecheck', 'lint', 'build'].includes(item))
      : ['test', 'typecheck', 'lint', 'build'];
    for (const scriptName of preferredScripts) {
      const scriptValue = packageJson.scripts[scriptName];
      if (!scriptValue || /no test specified/i.test(scriptValue)) continue;
      const command = scriptCommand(manager, scriptName);
      if (commands.some((entry) => entry.command === command)) continue;
      commands.push({
        command,
        source: repoFamily ? `repo-family:${repoFamily.key}` : 'inferred',
        kind: classifyVerificationCommand(command),
        meaningful: true,
      });
    }
    if (repoFamily?.type === 'ops-workspace') {
      if (existsSync(join(workdir, 'scripts'))) {
        const syntaxCommand = 'find scripts -name "*.sh" -maxdepth 2 -print0 | xargs -0 -I{} bash -n "{}"';
        commands.push({ command: syntaxCommand, source: 'repo-family:ops-workspace', kind: 'lint', meaningful: true });
      }
    }
  }

  if (existsSync(join(workdir, 'pyproject.toml')) || existsSync(join(workdir, 'pytest.ini'))) {
    if (!commands.some((entry) => entry.command === 'pytest')) {
      commands.push({ command: 'pytest', source: 'inferred', kind: 'test', meaningful: true });
    }
  }

  if (existsSync(join(workdir, 'Cargo.toml'))) {
    ['cargo test', 'cargo check'].forEach((command) => {
      if (!commands.some((entry) => entry.command === command)) {
        commands.push({ command, source: 'inferred', kind: classifyVerificationCommand(command), meaningful: true });
      }
    });
  }

  if (existsSync(join(workdir, 'go.mod')) && !commands.some((entry) => entry.command === 'go test ./...')) {
    commands.push({ command: 'go test ./...', source: 'inferred', kind: 'test', meaningful: true });
  }

  const priority = { test: 0, typecheck: 1, lint: 2, build: 3, other: 4 };
  return commands
    .filter((entry) => isSafeVerificationCommand(entry.command))
    .sort((left, right) => (priority[left.kind] ?? 99) - (priority[right.kind] ?? 99))
    .slice(0, 6);
}

function determineVerificationTier(results, planText) {
  const meaningfulPasses = results.filter((entry) => entry.meaningful && entry.exitCode === 0);
  const hasTestPass = meaningfulPasses.some((entry) => entry.kind === 'test');
  const hasBuildPass = meaningfulPasses.some((entry) => ['build', 'typecheck'].includes(entry.kind));
  const manualLiveSignals = /(vercel|preview|browser|manual verification|manual test|manual validation|live validation|production|webhook|external service|network tab)/i.test(planText || '');

  if (!meaningfulPasses.length) return 'BLOCKED';
  if (manualLiveSignals) return 'MANUAL_LIVE_VALIDATION_REQUIRED';
  if (hasTestPass && hasBuildPass) return 'SAFE_TO_MERGE';
  return 'SAFE_TO_PREVIEW_ONLY';
}

async function runStructuredVerification(workdir, planText) {
  const commands = inferVerificationCommands(workdir, planText);
  const repoFamily = detectRepoFamily(workdir);
  const results = [];

  for (const entry of commands) {
    try {
      const output = await execAsync(entry.command, {
        cwd: workdir,
        shell: '/bin/bash',
        timeout: 180_000,
        maxBuffer: 10 * 1024 * 1024,
      });
      results.push({
        command: entry.command,
        source: entry.source,
        kind: entry.kind,
        meaningful: entry.meaningful,
        exitCode: 0,
        summary: summarizeText(output, 400) || 'Command passed with no output.',
      });
    } catch (err) {
      results.push({
        command: entry.command,
        source: entry.source,
        kind: entry.kind,
        meaningful: entry.meaningful,
        exitCode: typeof err.code === 'number' ? err.code : 1,
        summary: summarizeText(err.stderr || err.stdout || err.message, 400) || 'Command failed with no output.',
        failureType: classifyFailure(err, 'VERIFY_FAILURE'),
      });
    }
  }

  const meaningfulResults = results.filter((entry) => entry.meaningful);
  const failures = meaningfulResults.filter((entry) => entry.exitCode !== 0);
  const blockers = [];

  if (!meaningfulResults.length) blockers.push('no meaningful verification commands were available or executed');
  if (failures.length) blockers.push(`${failures.length} verification command(s) failed`);

  const status = failures.length || !meaningfulResults.length
    ? 'BLOCKED'
    : determineVerificationTier(results, planText);

  return {
    verdict: failures.length || !meaningfulResults.length ? 'FAIL' : 'PASS',
    status,
    summary: failures.length
      ? `Verification failed: ${failures.map((entry) => `${entry.command} (${entry.exitCode})`).join(', ')}`
      : meaningfulResults.length
        ? `Verification passed via ${meaningfulResults.length} meaningful command(s).`
        : 'Verification failed closed.',
    commands: results,
    blockers,
    meaningfulVerificationRan: meaningfulResults.length > 0,
    repoFamily: repoFamily ? { key: repoFamily.key, type: repoFamily.type, product: repoFamily.product, previewAware: !!repoFamily.previewAware } : null,
    completedAt: new Date().toISOString(),
  };
}

async function stageReview() {
  const state = loadState();
  if (!state.plan) { console.error('No plan found. Run plan stage first.'); process.exit(1); }

  const context = gatherCodebaseContext(state.project || projectRoot);
  const lessons = readFileOr(join(tasksDir, 'lessons.md'));

  const prompt = loadPrompt('02_plan_review.md', {
    PLAN_FROM_STAGE_1: state.plan,
    CODEBASE_CONTEXT: context,
    LESSONS_MD: lessons,
  });

  const { reasons } = assessReviewComplexity(state.plan);
  const primaryModel = PIPELINE_CONFIG.review?.primary?.model || 'claude-sonnet-4-6';
  console.error(`🔍 REVIEW MODE — running structured review via ${primaryModel}${reasons.length ? ` (${reasons.join('; ')})` : ''}`);

  const reviewResult = await executeStructuredReview({
    mode: 'plan-review',
    prompt,
    workdir: state.project || projectRoot,
  });

  archive('review', JSON.stringify(reviewResult, null, 2));

  state.stage = reviewResult.verdict === 'PASS' ? 'reviewed' : 'review-failed';
  state.reviewPrompt = prompt;
  state.reviewMode = reviewResult.model;
  state.reviewReasons = reasons;
  state.reviewTimestamp = new Date().toISOString();
  state.reviewResult = reviewResult;
  refreshGateState(state);
  saveState(state);

  process.stdout.write(JSON.stringify(reviewResult, null, 2));
}

async function stageApprove() {
  const state = loadState();
  const modifications = getArg('modifications');
  const decision = getArg('decision') || 'approve';
  
  if (decision === 'approve') {
    state.stage = 'approved';
    state.finalizedPlan = modifications 
      ? `${state.plan}\n\n## Approved Modifications\n${modifications}`
      : state.plan;
    state.approvedAt = new Date().toISOString();
    state.planApproval = { approvedAt: state.approvedAt, modifications: modifications || null };
    refreshGateState(state);
    saveState(state);
    console.log('✅ Plan approved. Ready for build.');
  } else if (decision === 'approve-merge' || decision === 'merge') {
    state.mergeApproval = {
      approvedAt: new Date().toISOString(),
      notes: modifications || null,
    };
    refreshGateState(state);
    saveState(state);
    console.log(`✅ Merge approval recorded. Gate status: ${state.mergeGate.status}`);
  } else if (decision === 'replan') {
    state.stage = 'idle';
    state.replanFeedback = modifications;
    refreshGateState(state);
    saveState(state);
    console.log('🔄 Marked for re-planning.');
  } else if (decision === 'abort') {
    state.stage = 'aborted';
    refreshGateState(state);
    saveState(state);
    console.log('❌ Task aborted.');
  }
}

async function ensureCleanWorkingTree(workdir) {
  const status = await gitExec('git status --porcelain', workdir);
  if (status.trim()) {
    await gitExec('git add -A', workdir);
    await gitExec('git stash push -m "cody-pipeline-auto-stash"', workdir);
    console.error('   Stashed uncommitted changes before branch switch.');
  }
}

async function stageBuild() {
  const state = loadState();
  if (state.stage !== 'approved') { 
    console.error(`Cannot build — current stage is "${state.stage}". Need "approved".`); 
    process.exit(1); 
  }
  
  const workdir = state.project || projectRoot;
  const isUI = args.includes('--ui');
  
  console.error(`🌿 Creating feature branch...`);
  await ensureCleanWorkingTree(workdir);
  const { branch, defaultBranch } = await createFeatureBranch(workdir, state.task || 'task');
  state.branch = branch;
  state.defaultBranch = defaultBranch;
  console.error(`   Branch: ${branch} (from ${defaultBranch})`);
  
  if (isUI) console.error(`🎨 UI mode — injecting frontend design rules`);
  console.error(`🔨 BUILD MODE — Codex CLI executing plan...`);
  
  const uiSection = isUI ? `\n# FRONTEND DESIGN RULES (MANDATORY)\n${loadUITaste()}\n---\n` : '';
  
  const buildPrompt = loadPrompt('03_build_mode.md', {
    FINALIZED_APPROVED_PLAN: state.finalizedPlan,
  }) + uiSection;
  
  const result = await callCodex(buildPrompt, workdir);
  
  console.error(`📤 Committing and pushing to ${branch}...`);
  const scopeFiles = Array.isArray(state.files) ? state.files : [];
  const pushResult = await commitAndPush(workdir, branch, `[Cody] ${(state.task || 'task').slice(0, 72)}`, scopeFiles);
  
  archive('build', `Branch: ${branch}\nPush: ${JSON.stringify(pushResult)}\n\n${result}`);
  
  state.stage = 'built';
  state.buildResult = result;
  state.pushResult = pushResult;
  state.builtAt = new Date().toISOString();
  saveState(state);
  
  process.stdout.write(result);
  if (pushResult.pushed) {
    process.stdout.write(`\n\n📤 Pushed to branch: ${branch}\n${pushResult.diffStat}`);
  }
}

async function stageVerify() {
  const state = loadState();
  if (!['built', 'fixed'].includes(state.stage)) {
    console.error(`Cannot verify — current stage is "${state.stage}".`);
    process.exit(1);
  }
  
  console.error(`✔️  VERIFY MODE — Running structured verification...`);

  const workdir = state.project || projectRoot;
  const result = await runStructuredVerification(workdir, state.finalizedPlan || state.plan || '');

  state.verifyResult = result.summary;
  state.verifyResultJson = result;
  state.verifiedAt = new Date().toISOString();

  if (result.verdict === 'PASS') {
    state.stage = 'verified';
  } else {
    state.stage = 'verify-failed';
    state.fixIteration = (state.fixIteration || 0);
  }

  refreshGateState(state);
  saveState(state);
  process.stdout.write(JSON.stringify(result, null, 2));
}

async function stageFix() {
  const state = loadState();
  state.fixIteration = (state.fixIteration || 0) + 1;
  
  if (state.fixIteration > 3) {
    console.error('⚠️  Fix loop exceeded 3 iterations. Escalating to user.');
    state.stage = 'fix-escalated';
    saveState(state);
    process.stdout.write(`⚠️ FIX LOOP EXCEEDED 3 ITERATIONS\n\nLast verification result:\n${state.verifyResult}\n\nOptions:\n1. RE-PLAN — rethink approach\n2. FORCE-APPROVE — accept as-is\n3. ABORT — cancel task`);
    return;
  }
  
  console.error(`🔧 FIX MODE — Iteration ${state.fixIteration}/3...`);
  
  const failures = getArg('failures') || state.verifyResult || 'Unknown failures';
  
  const fixPrompt = `# AUTONOMOUS BUG FIX — Iteration ${state.fixIteration}/3

The following verifications FAILED after implementation:
${failures}

RULES:
- Find the ROOT CAUSE. Do not patch symptoms.
- Fix ONLY what's broken. Do not refactor unrelated code.
- After fixing, re-run ALL tests (not just failing ones).
- If you cannot determine root cause, output a DEVIATION REPORT.

Original plan for context:
${state.finalizedPlan}`;

  const result = await callCodex(fixPrompt, state.project || projectRoot);
  
  state.stage = 'fixed';
  state.fixResult = result;
  saveState(state);
  
  process.stdout.write(result);
}

// ── Project Helpers ────────────────────────────────────────

function getProjectDir(slug) {
  const dir = join(projectsDir, slug);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function getProjectState(slug) {
  const sf = join(getProjectDir(slug), 'state.json');
  if (existsSync(sf)) return JSON.parse(readFileSync(sf, 'utf-8'));
  return { stage: 'idle', tasks: [], completedTasks: [], currentTask: null };
}

function saveProjectState(slug, state) {
  state.updatedAt = new Date().toISOString();
  writeFileSync(join(getProjectDir(slug), 'state.json'), JSON.stringify(state, null, 2));
}

const UI_TASK_TYPES = new Set(['ui', 'fullstack']);

function parseTasks(planText) {
  const tasks = [];
  const taskRegex = /#### TASK (\d+): (.+)\n([\s\S]*?)(?=#### TASK \d+:|### DEPENDENCY|### ESTIMATES|### TASK TYPE|$)/g;
  let match;
  
  while ((match = taskRegex.exec(planText)) !== null) {
    const num = parseInt(match[1]);
    const title = match[2].trim();
    const body = match[3];
    
    const getField = (name) => {
      const m = body.match(new RegExp(`- \\*\\*${name}\\*\\*:\\s*(.+)`, 'i'));
      return m ? m[1].trim() : '';
    };
    
    const depsStr = getField('depends');
    const deps = depsStr.toLowerCase() === 'none' ? [] : 
      depsStr.split(',').map(d => parseInt(d.trim())).filter(d => !isNaN(d));
    
    const taskType = getField('type').toLowerCase().split(/[^a-z]/)[0] || 'backend';
    
    tasks.push({
      id: num,
      title,
      type: taskType,
      isUI: UI_TASK_TYPES.has(taskType),
      depends: deps,
      files: getField('files'),
      description: getField('description'),
      verification: getField('verification'),
      rollback: getField('rollback'),
      status: 'pending',
      commit: null,
    });
  }
  
  return tasks;
}

function loadUITaste() {
  const tastePath = join(CODY_HOME, 'prompts/ui-taste.md');
  return existsSync(tastePath) ? readFileSync(tastePath, 'utf-8') : '';
}

function getNextTask(tasks) {
  for (const task of tasks) {
    if (task.status !== 'pending') continue;
    const depsComplete = task.depends.every(depId => {
      const dep = tasks.find(t => t.id === depId);
      return dep && dep.status === 'complete';
    });
    if (depsComplete) return task;
  }
  return null;
}

function generateTodoMd(projectName, tasks) {
  let md = `# ${projectName}\n\n`;
  md += `**Progress:** ${tasks.filter(t => t.status === 'complete').length}/${tasks.length} tasks complete\n\n`;
  
  for (const task of tasks) {
    const checkbox = task.status === 'complete' ? '[x]' : '[ ]';
    const statusBadge = task.status === 'in-progress' ? ' 🔨' : task.status === 'failed' ? ' ❌' : '';
    const typeBadge = task.isUI ? ' 🎨' : task.type === 'api' ? ' 🔌' : task.type === 'infra' ? ' ⚙️' : '';
    md += `- ${checkbox} **Task ${task.id}**: ${task.title}${statusBadge}${typeBadge}\n`;
    md += `  - Type: ${task.type || 'backend'} | Depends: ${task.depends.length ? task.depends.join(', ') : 'none'}\n`;
    md += `  - Files: ${task.files}\n`;
    md += `  - Status: ${task.status}`;
    if (task.commit) md += ` (${task.commit})`;
    md += '\n';
  }
  
  return md;
}

function updateProjectsMd(slug, updates) {
  let content = readFileOr(projectsFile, '');
  const row = `| ${updates.name || slug} | ${updates.status || 'planning'} | ${updates.branch || '-'} | ${updates.taskProgress || '0/0'} | ${updates.started || new Date().toISOString().slice(0, 10)} | ${updates.completed || '-'} |`;
  
  const slugPattern = new RegExp(`\\|[^|]*${slug}[^|]*\\|.*\\|.*\\|.*\\|.*\\|.*\\|`);
  if (slugPattern.test(content)) {
    content = content.replace(slugPattern, row);
  } else {
    content = content.replace('<!-- ', `${row}\n<!-- `);
  }
  
  writeFileSync(projectsFile, content);
}

// ── Project Pipeline Stages ───────────────────────────────

async function stagePRD() {
  const name = projectSlug;
  const brief = getArg('brief') || getArg('task');
  if (!name) { console.error('--name required'); process.exit(1); }

  const projDir = getProjectDir(name);
  const prdFile = join(projDir, 'prd.md');

  const content = getArg('content');
  if (content) {
    writeFileSync(prdFile, content);
    console.log(`✅ PRD saved to ${prdFile}`);
    
    const state = getProjectState(name);
    state.hasPrd = true;
    state.prdTimestamp = new Date().toISOString();
    if (brief) state.brief = brief;
    saveProjectState(name, state);
    return;
  }

  const template = loadPrompt('00_prd.md', {
    PROJECT_NAME: name,
    PROJECT_BRIEF: brief || '[No brief provided]',
  });

  writeFileSync(prdFile, template);
  console.error(`📋 PRD template created at: ${prdFile}`);
  process.stdout.write(template);
}

async function stagePlanProject() {
  const brief = getArg('brief') || getArg('task');
  const name = projectSlug;
  if (!brief) { console.error('--brief required'); process.exit(1); }
  if (!name) { console.error('--name required (project slug, e.g. "mission-control")'); process.exit(1); }
  
  console.error(`🧠 PROJECT PLAN MODE — Gemini 3.1 Pro decomposing project "${name}"...`);
  
  const projDir = getProjectDir(name);
  const context = gatherCodebaseContext(projectRoot);
  const lessons = readFileOr(join(tasksDir, 'lessons.md'));
  
  writeFileSync(join(projDir, 'brief.md'), `# ${name}\n\n${brief}`);
  
  const prdFile = join(projDir, 'prd.md');
  const hasPrd = existsSync(prdFile);
  const planningInput = hasPrd
    ? `${readFileSync(prdFile, 'utf-8')}\n\n## Additional Context\n${brief}`
    : brief;
  
  if (hasPrd) console.error(`   📋 Using PRD from ${prdFile}`);

  const prompt = loadPrompt('06_project_plan.md', {
    PROJECT_ROOT: projectRoot,
    CODEBASE_CONTEXT: context,
    LESSONS_MD: lessons,
    PROJECT_BRIEF: planningInput,
  });
  
  const plan = await callGemini(prompt, { temperature: 0.3, maxTokens: 32000 });
  
  writeFileSync(join(projDir, 'plan.md'), plan);
  archive('plan', `[PROJECT: ${name}]\n\n${plan}`);
  
  const tasks = parseTasks(plan);
  
  if (tasks.length === 0) {
    console.error('⚠️  No tasks could be parsed from the plan. Check the plan format.');
    process.stdout.write(plan);
    return;
  }
  
  const todoMd = generateTodoMd(name, tasks);
  writeFileSync(join(projDir, 'todo.md'), todoMd);
  
  const state = getProjectState(name);
  state.stage = 'planned';
  state.name = name;
  state.project = projectRoot;
  state.brief = brief;
  state.tasks = tasks;
  state.totalTasks = tasks.length;
  state.planTimestamp = new Date().toISOString();
  saveProjectState(name, state);
  
  updateProjectsMd(name, {
    name,
    status: 'planning',
    taskProgress: `0/${tasks.length}`,
    started: new Date().toISOString().slice(0, 10),
  });
  
  const mainState = loadState();
  mainState.stage = 'planned';
  mainState.task = brief;
  mainState.project = projectRoot;
  mainState.plan = plan;
  mainState.projectSlug = name;
  mainState.isProject = true;
  mainState.planTimestamp = new Date().toISOString();
  saveState(mainState);
  
  console.error(`\n📋 Decomposed into ${tasks.length} tasks.`);

  const innovation = await runInnovationCheck(plan);
  const output = innovation
    ? `${plan}\n\n---\n\n## 💡 Innovation Check\n*"What's the single smartest addition you could make to this plan?"*\n\n${innovation}\n\n> Incorporate this before approving, or say "approve" to proceed as-is.`
    : plan;

  process.stdout.write(output);
}

async function stageBuildNext() {
  const name = projectSlug;
  if (!name) { console.error('--name required'); process.exit(1); }
  
  const state = getProjectState(name);
  if (!state.tasks || state.tasks.length === 0) {
    console.error('No tasks found. Run plan-project first.');
    process.exit(1);
  }
  
  const nextTask = getNextTask(state.tasks);
  if (!nextTask) {
    const pending = state.tasks.filter(t => t.status === 'pending');
    const failed = state.tasks.filter(t => t.status === 'failed');
    if (pending.length === 0 && failed.length === 0) {
      console.log('✅ All tasks complete!');
      state.stage = 'all-built';
      saveProjectState(name, state);
      return;
    }
    if (failed.length > 0) {
      console.error(`❌ ${failed.length} failed task(s) blocking progress. Fix them first.`);
      failed.forEach(t => console.error(`  - Task ${t.id}: ${t.title}`));
    } else {
      console.error('⚠️  No tasks ready (dependency cycle or all blocked).');
    }
    process.exit(1);
  }
  
  const workdir = state.project || projectRoot;
  
  if (!state.branch) {
    await ensureCleanWorkingTree(workdir);
    console.error(`🌿 Creating feature branch...`);
    const { branch, defaultBranch } = await createFeatureBranch(workdir, name);
    state.branch = branch;
    state.defaultBranch = defaultBranch;
    console.error(`   Branch: ${branch}`);
  }
  
  nextTask.status = 'in-progress';
  state.currentTask = nextTask.id;
  saveProjectState(name, state);
  
  const completedContext = state.tasks
    .filter(t => t.status === 'complete')
    .map(t => `✅ Task ${t.id}: ${t.title}\n   Files: ${t.files}`)
    .join('\n');
  
  const uiTasteSection = nextTask.isUI ? `
# FRONTEND DESIGN RULES (MANDATORY — READ BEFORE WRITING ANY UI CODE)
You are building a UI component. You MUST strictly follow all rules below.
These rules exist to prevent generic "AI slop" UI and enforce a premium, modern aesthetic.

${loadUITaste()}

---
` : '';

  const buildPrompt = `# ROLE
You are an expert implementation engineer executing one task from a larger project plan.
${nextTask.isUI ? '**This is a UI task. The Frontend Design Rules section below is MANDATORY.**' : ''}
${uiTasteSection}
# CURRENT TASK
**Task ${nextTask.id}/${state.totalTasks}: ${nextTask.title}**
**Type:** ${nextTask.type}

${nextTask.description}

**Files to create/modify:** ${nextTask.files}
**Verification:** ${nextTask.verification}

# PREVIOUSLY COMPLETED TASKS
${completedContext || 'None — this is the first task.'}

# MASTER PLAN CONTEXT
${readFileOr(join(getProjectDir(name), 'plan.md'), '[Plan not found]').slice(0, 8000)}

# EXECUTION RULES
- Execute ONLY this task. Do not work on other tasks.
- Follow the task description precisely.
- After completing, run the verification step.
- If verification fails, report the failure — do NOT proceed.
- If you hit a blocker not covered by the plan, output a DEVIATION REPORT and stop.
- Every function gets a docstring. Every error path gets handling.
- No TODO comments. No debug prints.
${nextTask.isUI ? '- Apply ALL Frontend Design Rules. No exceptions. No generic UI.' : ''}

# PROGRESS FORMAT
When complete, output:
\`\`\`
✅ Task ${nextTask.id}/${state.totalTasks}: ${nextTask.title}
   Files changed: [list]
   Verification: [PASS/FAIL]
\`\`\``;

  console.error(`🔨 Building Task ${nextTask.id}/${state.totalTasks}: ${nextTask.title}...`);
  
  let result;
  try {
    result = await callCodex(buildPrompt, workdir);
  } catch (err) {
    nextTask.status = 'failed';
    nextTask.error = err.message;
    saveProjectState(name, state);
    console.error(`❌ Task ${nextTask.id} failed: ${err.message}`);
    process.stdout.write(`❌ Task ${nextTask.id} FAILED\n\n${err.message}`);
    return;
  }
  
  try {
    const scopeFiles = String(nextTask.files || '').split(',').map((f) => f.trim()).filter(Boolean);
    const pushResult = await commitAndPush(workdir, state.branch, `[Cody] Task ${nextTask.id}/${state.totalTasks}: ${nextTask.title}`, scopeFiles);
    if (pushResult.pushed) {
      const hash = await gitExec('git rev-parse --short HEAD', workdir);
      nextTask.commit = hash;
      console.error(`📤 Committed: ${hash}`);
    }
  } catch (err) {
    console.error(`⚠️  Commit failed (may have no changes): ${err.message}`);
  }
  
  const verificationPass = /Verification:\s*PASS/i.test(result);
  const explicitFail = /Verification:\s*FAIL/i.test(result) || /DEVIATION REPORT/i.test(result);
  const passed = verificationPass && !explicitFail;
  
  if (passed) {
    nextTask.status = 'complete';
    state.currentTask = null;
  } else {
    nextTask.status = 'failed';
    nextTask.error = result;
    state.currentTask = null;
  }
  
  writeFileSync(join(getProjectDir(name), 'todo.md'), generateTodoMd(name, state.tasks));
  
  const done = state.tasks.filter(t => t.status === 'complete').length;
  updateProjectsMd(name, {
    name,
    status: 'in-progress',
    branch: state.branch,
    taskProgress: `${done}/${state.totalTasks}`,
    started: state.planTimestamp?.slice(0, 10),
  });
  
  saveProjectState(name, state);
  
  process.stdout.write(result);
  
  const remaining = state.tasks.filter(t => t.status === 'pending').length;
  if (remaining > 0) {
    process.stdout.write(`\n\n📋 Progress: ${done}/${state.totalTasks} tasks complete. ${remaining} remaining.`);
  } else if (state.tasks.every(t => t.status === 'complete')) {
    process.stdout.write(`\n\n🎉 All ${state.totalTasks} tasks complete! Ready for QC.`);
  }
}

async function stageBuildAll() {
  const name = projectSlug;
  if (!name) { console.error('--name required'); process.exit(1); }
  
  let state = getProjectState(name);
  if (!state.tasks || state.tasks.length === 0) {
    console.error('No tasks found. Run plan-project first.');
    process.exit(1);
  }
  
  const maxIterations = state.totalTasks + 3;
  let iteration = 0;
  
  while (iteration < maxIterations) {
    iteration++;
    
    // Reload state each iteration (build-next mutates it)
    state = getProjectState(name);
    
    const pending = state.tasks.filter(t => t.status === 'pending');
    const failed = state.tasks.filter(t => t.status === 'failed');
    
    if (pending.length === 0) {
      if (failed.length === 0) {
        console.log(`\n🎉 All ${state.totalTasks} tasks complete!`);
        state.stage = 'all-built';
        saveProjectState(name, state);
        updateProjectsMd(name, {
          name,
          status: 'verifying',
          branch: state.branch,
          taskProgress: `${state.totalTasks}/${state.totalTasks}`,
        });
        return;
      } else {
        console.error(`\n❌ ${failed.length} task(s) failed. Cannot continue.`);
        failed.forEach(t => console.error(`  Task ${t.id}: ${t.title}`));
        process.stdout.write(`\n❌ BUILD STOPPED — ${failed.length} failed task(s):\n`);
        failed.forEach(t => process.stdout.write(`  Task ${t.id}: ${t.title}\n`));
        return;
      }
    }
    
    const nextTask = getNextTask(state.tasks);
    if (!nextTask) {
      console.error('⚠️  No tasks ready — possible dependency issue.');
      return;
    }
    
    // Run the next task directly (in-process, async — no subprocess)
    try {
      await stageBuildNext();
    } catch (err) {
      console.error(`Task execution error: ${err.message}`);
      // Check if the failure was recorded
      const refreshed = getProjectState(name);
      if (refreshed.tasks.some(t => t.status === 'failed')) {
        process.stdout.write(`\n❌ BUILD STOPPED — task failed. Check logs.`);
        return;
      }
    }
  }
  
  console.error('⚠️  Safety cap reached. Something went wrong.');
}

async function stageProjectStatus() {
  const name = projectSlug;
  if (!name) { console.error('--name required'); process.exit(1); }
  
  const state = getProjectState(name);
  const done = state.tasks?.filter(t => t.status === 'complete').length || 0;
  const failed = state.tasks?.filter(t => t.status === 'failed').length || 0;
  const pending = state.tasks?.filter(t => t.status === 'pending').length || 0;
  const inProgress = state.tasks?.filter(t => t.status === 'in-progress').length || 0;
  
  const output = {
    project: name,
    stage: state.stage,
    branch: state.branch || null,
    progress: `${done}/${state.totalTasks || 0}`,
    tasks: { total: state.totalTasks || 0, complete: done, failed, pending, inProgress },
    currentTask: state.currentTask,
    timestamps: {
      planned: state.planTimestamp,
      started: state.startedAt,
      updated: state.updatedAt,
    },
    taskList: state.tasks?.map(t => ({
      id: t.id, title: t.title, status: t.status, depends: t.depends, commit: t.commit,
    })) || [],
  };
  
  console.log(JSON.stringify(output, null, 2));
}

async function stageQC() {
  let state, workdir, branch, taskDesc;
  
  if (projectSlug) {
    const projState = getProjectState(projectSlug);
    workdir = projState.project || projectRoot;
    branch = projState.branch;
    taskDesc = projState.brief || projState.name;
    state = { ...loadState(), ...projState, finalizedPlan: readFileOr(join(getProjectDir(projectSlug), 'plan.md'), '[No plan]') };
  } else {
    state = loadState();
    workdir = state.project || projectRoot;
    branch = state.branch;
    taskDesc = state.task;
    if (!['verified', 'done'].includes(state.stage) && state.stage !== 'built' && state.stage !== 'all-built') {
      console.error(`Cannot QC — current stage is "${state.stage}".`);
      process.exit(1);
    }
  }
  
  if (!branch) {
    console.error('No feature branch found in state. Cannot run QC.');
    process.exit(1);
  }
  
  console.error(`🔍 QC MODE — Running structured adversarial QC...`);
  
  const { diff, stat, log, defaultBranch } = await getDiff(workdir, branch);
  
  const qcReport = `# QC Review — Feature Branch Diff

## Branch Info
- **Feature branch:** ${branch}
- **Base branch:** ${defaultBranch}
- **Task:** ${taskDesc || state.task || 'Unknown'}

## Commits
${log}

## Diff Summary
\`\`\`
${stat}
\`\`\`

## Full Diff
\`\`\`diff
${diff.slice(0, 50000)}${diff.length > 50000 ? '\n[...truncated, diff too large]' : ''}
\`\`\`

## Approved Plan (for reference)
${state.finalizedPlan || state.plan || '[No plan found]'}

## QC Checklist
- [ ] Diff matches the approved plan — no unplanned changes
- [ ] No security issues (hardcoded secrets, exposed endpoints, etc.)
- [ ] No leftover debug code (console.log, print, TODO comments)
- [ ] Error handling is complete — no silent failures
- [ ] Edge cases from the plan are handled
- [ ] Code is clean and self-documenting
- [ ] No regressions to existing functionality
`;

  const qcPrompt = loadPrompt('05_qc_review.md', {
    TASK_DESCRIPTION: taskDesc || state.task || 'Unknown task',
    QC_REPORT: qcReport,
  });
  const qcResult = await executeStructuredReview({
    mode: 'qc-review',
    prompt: qcPrompt,
    workdir,
  });
  qcResult.mergeRecommendation = normalizeMergeRecommendation(qcResult.mergeRecommendation);

  archive('review', JSON.stringify({ qcReport, qcResult }, null, 2));
  
  state.stage = qcResult.verdict === 'PASS' ? 'qc-passed' : 'qc-failed';
  state.qcReport = qcReport;
  state.qcResult = qcResult;
  state.qcTimestamp = new Date().toISOString();
  refreshGateState(state);
  saveState(state);
  
  process.stdout.write(JSON.stringify({ qcReport, qcResult }, null, 2));
}

async function stageMerge() {
  const state = loadState();
  const workdir = state.project || projectRoot;
  const branch = state.branch;
  
  if (!branch) {
    console.error('No feature branch found in state.');
    process.exit(1);
  }
  
  refreshGateState(state);
  saveState(state);

  if (!state.mergeGate?.mergeAllowed) {
    process.stdout.write(JSON.stringify({
      status: state.mergeGate?.status || 'BLOCKED',
      mergeAllowed: false,
      blockers: state.mergeGate?.blockers || ['merge gate failed'],
      verificationTier: state.mergeGate?.verificationTier || 'BLOCKED',
      approvalRecorded: !!state.mergeGate?.approvalRecorded,
    }, null, 2));
    return;
  }

  console.error(`🔀 MERGE MODE — Gate passed, merging ${branch}...`);
  
  try {
    const result = await mergeBranch(workdir, branch);
    
    const archiveFile = join(tasksDir, 'archive', `${timestamp()}_${(state.task || 'task').slice(0, 50).replace(/[^a-zA-Z0-9]/g, '_')}.md`);
    writeFileSync(archiveFile, `# Task: ${state.task}\n\n## Branch: ${branch}\n## Merged into: ${result.into}\n\n## Plan\n${state.plan}\n\n## Build Result\n${state.buildResult}\n\n## Verification\n${state.verifyResult || 'N/A'}\n\n## QC\n${state.qcReport || 'N/A'}`);
    
    const lessonsFile = join(tasksDir, 'lessons.md');
    const existing = readFileOr(lessonsFile, '');
    const entry = `\n## ${new Date().toISOString().slice(0, 10)} — ${(state.task || 'task').slice(0, 80)}\n- Outcome: SUCCESS\n- Branch: ${branch} → ${result.into}\n- Fix iterations: ${state.fixIteration || 0}\n- Key learnings: [auto-captured]\n`;
    writeFileSync(lessonsFile, existing + entry);
    
    state.stage = 'done';
    state.mergedAt = new Date().toISOString();
    state.mergedInto = result.into;
    refreshGateState(state);
    saveState(state);
    
    process.stdout.write(`✅ MERGED\n\nBranch ${branch} → ${result.into}\nFeature branch deleted.\nTask complete.`);
  } catch (err) {
    console.error(`Merge failed: ${err.message}`);
    process.stdout.write(`❌ MERGE FAILED\n\nError: ${err.message}\n\nThe feature branch ${branch} is still intact. Manual intervention may be needed.`);
  }
}

async function stageStatus() {
  const state = loadState();
  refreshGateState(state);
  const output = {
    stage: state.stage,
    task: state.task || null,
    project: state.project || null,
    branch: state.branch || null,
    fixIteration: state.fixIteration || 0,
    review: state.reviewResult || null,
    verify: state.verifyResultJson || null,
    qc: state.qcResult || null,
    mergeGate: state.mergeGate || null,
    timestamps: {
      plan: state.planTimestamp,
      review: state.reviewTimestamp,
      approved: state.approvedAt,
      built: state.builtAt,
      verified: state.verifiedAt,
      qc: state.qcTimestamp,
      merged: state.mergedAt,
      done: state.doneAt,
    },
  };
  console.log(JSON.stringify(output, null, 2));
}

// ── Main ──────────────────────────────────────────────────
const stages = { 
  plan: stagePlan, review: stageReview, approve: stageApprove, 
  build: stageBuild, verify: stageVerify, fix: stageFix, 
  qc: stageQC, merge: stageMerge, status: stageStatus,
  'prd': stagePRD,
  'plan-project': stagePlanProject,
  'build-next': stageBuildNext,
  'build-all': stageBuildAll,
  'project-status': stageProjectStatus,
};

if (!stage || !stages[stage]) {
  console.error('Usage: node orchestrate.mjs <stage> [options]');
  console.error('');
  console.error('Single-task:  plan | review | approve | build | verify | fix | qc | merge | status');
  console.error('Multi-task:   prd | plan-project | build-next | build-all | project-status');
  console.error('');
  console.error('Options:');
  console.error('  --project /path    Project/repo root directory');
  console.error('  --task "desc"      Task description (plan stage)');
  console.error('  --brief "desc"     Project brief (plan-project stage)');
  console.error('  --name "slug"      Project slug (plan-project, build-next, build-all, project-status)');
  console.error('  --decision X       approve|replan|abort (approve stage)');
  console.error('  --modifications X  Modifications text (approve stage)');
  console.error('  --ui               Inject frontend design rules (build stage, single-task)');
  process.exit(1);
}

stages[stage]().catch(err => { console.error(err); process.exit(1); });
