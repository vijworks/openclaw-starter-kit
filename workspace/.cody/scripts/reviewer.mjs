#!/usr/bin/env node
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { exec as _exec } from 'child_process';

const CODY_HOME = '/home/node/.openclaw/workspace/.cody';
const GEMINI_SCRIPT = join(CODY_HOME, 'scripts/gemini.mjs');
const KIMI_BIN = `${process.env.HOME}/.local/bin/kimi`;
const PIPELINE_CONFIG_FILE = join(CODY_HOME, 'config', 'pipeline.json');
const DEFAULT_PIPELINE_CONFIG = {
  review: {
    primary: { provider: 'anthropic-proxy', model: 'claude-sonnet-4-6' },
    fallbacks: [
      { provider: 'kimi-cli', model: 'kimi-k2-thinking-turbo' },
      { provider: 'gemini-api', model: 'gemini-3.1-pro-preview' }
    ]
  },
  qc: {
    primary: { provider: 'anthropic-proxy', model: 'claude-opus-4-6' },
    fallbacks: [
      { provider: 'kimi-cli', model: 'kimi-k2-thinking-turbo' },
      { provider: 'gemini-api', model: 'gemini-3.1-pro-preview' }
    ]
  },
  anthropicProxy: { url: 'http://127.0.0.1:3456/v1/messages' }
};

function loadPipelineConfig() {
  if (!existsSync(PIPELINE_CONFIG_FILE)) return DEFAULT_PIPELINE_CONFIG;
  try {
    const parsed = JSON.parse(readFileSync(PIPELINE_CONFIG_FILE, 'utf-8'));
    return {
      ...DEFAULT_PIPELINE_CONFIG,
      ...parsed,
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
  } catch {
    return DEFAULT_PIPELINE_CONFIG;
  }
}

const PIPELINE_CONFIG = loadPipelineConfig();
const args = process.argv.slice(2);
const getArg = (name) => {
  const idx = args.indexOf(`--${name}`);
  return idx !== -1 ? args[idx + 1] : null;
};

const DEFAULT_EXEC_TIMEOUT_MS = 15000;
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
      if (err) reject(err); else resolve(stdout ?? '');
    });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`timeout after ${timeoutMs}ms`));
    }, timeoutMs);
  });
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

function normalizeMergeRecommendation(value) {
  const normalized = String(value || '').trim().toUpperCase();
  return ['MERGE', 'FIX_FIRST', 'BLOCK'].includes(normalized) ? normalized : 'BLOCK';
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

function buildReviewSchemaInstructions(mode) {
  if (mode === 'plan-review') {
    return `Return exactly one valid JSON object and nothing else. Schema:\n{\n  "verdict": "PASS" | "FAIL",\n  "summary": "string",\n  "issues": [\n    {\n      "severity": "critical" | "high" | "medium" | "low",\n      "section": "architecture" | "code_quality" | "tests" | "performance" | "security" | "general",\n      "title": "string",\n      "problem": "string",\n      "fixRequired": true | false,\n      "recommendedAction": "string"\n    }\n  ],\n  "blockers": ["string"],\n  "recommendedActions": ["string"]\n}\nRules: be concise, skeptical, and deterministic. If any blocker exists, verdict must be FAIL.`;
  }
  return `Return exactly one valid JSON object and nothing else. Schema:\n{\n  "verdict": "PASS" | "FAIL",\n  "summary": "string",\n  "issues": [\n    {\n      "severity": "critical" | "high" | "medium" | "low",\n      "section": "plan_compliance" | "security" | "debug_artifacts" | "error_handling" | "edge_cases" | "code_quality" | "regressions" | "dependencies" | "general",\n      "title": "string",\n      "problem": "string",\n      "fixRequired": true | false,\n      "recommendedAction": "string",\n      "file": "path or null",\n      "line": 123\n    }\n  ],\n  "blockers": ["string"],\n  "recommendedActions": ["string"],\n  "mergeRecommendation": "MERGE" | "FIX_FIRST" | "BLOCK"\n}\nRules: verdict PASS only if mergeRecommendation is MERGE and blockers is empty.`;
}

function getProviderSequence(mode) {
  const config = mode === 'plan-review' ? PIPELINE_CONFIG.review : PIPELINE_CONFIG.qc;
  return [config.primary, ...(config.fallbacks || [])].filter(Boolean);
}

async function callAnthropicProxy(prompt, model) {
  const url = process.env.CODY_ANTHROPIC_PROXY_URL || PIPELINE_CONFIG.anthropicProxy?.url || DEFAULT_PIPELINE_CONFIG.anthropicProxy.url;
  const proxyKey = process.env.ANTHROPIC_PROXY_KEY || process.env.OPENCLAW_PROXY_KEY || '';
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...(proxyKey ? { 'x-proxy-key': proxyKey } : {}),
    },
    body: JSON.stringify({
      model,
      max_tokens: 4000,
      temperature: 0,
      messages: [{ role: 'user', content: prompt }],
    }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!response.ok) {
    throw new Error(`Anthropic proxy failed (${response.status}): ${summarizeText(await response.text(), 240)}`);
  }
  const payload = await response.json();
  const text = Array.isArray(payload?.content)
    ? payload.content.filter((item) => item?.type === 'text').map((item) => item.text || '').join('\n')
    : '';
  if (!text.trim()) throw new Error('Anthropic proxy returned no text');
  return text;
}

async function callKimiCli(prompt, model, workdir) {
  const tmpFile = `/tmp/cody-kimi-${Date.now()}.md`;
  require('fs').writeFileSync(tmpFile, prompt);
  try {
    return await execAsync(
      `export PATH="$HOME/.local/bin:$PATH" && export KIMI_CLI_NO_AUTO_UPDATE=1 && ${KIMI_BIN} --print --prompt "$(cat ${tmpFile})" --final-message-only -w '${String(workdir).replace(/'/g, `'\\''`)}'`,
      { maxBuffer: 50 * 1024 * 1024, timeout: 600_000, shell: '/bin/bash' },
    );
  } finally {
    try { require('fs').unlinkSync(tmpFile); } catch {}
  }
}

async function callGeminiModel(prompt, model) {
  const tmpFile = `/tmp/cody-gemini-${Date.now()}.md`;
  require('fs').writeFileSync(tmpFile, prompt);
  try {
    return await execAsync(
      `node '${GEMINI_SCRIPT}' --file '${tmpFile}' --temperature 0 --max-tokens 8000 --model '${model}'`,
      { maxBuffer: 50 * 1024 * 1024, timeout: 600_000, shell: '/bin/bash' },
    );
  } finally {
    try { require('fs').unlinkSync(tmpFile); } catch {}
  }
}

async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export async function executeStructuredReview({ mode, prompt, workdir }) {
  const attempts = [];
  const providerSequence = getProviderSequence(mode);
  const wrappedPrompt = `${prompt}\n\n---\n\n${buildReviewSchemaInstructions(mode)}\nDo not ask the user follow-up questions. Complete the review in one pass.`;

  for (let index = 0; index < providerSequence.length; index += 1) {
    const providerConfig = providerSequence[index];
    const provider = providerConfig.provider;
    const model = providerConfig.model;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        let rawText;
        if (provider === 'anthropic-proxy') rawText = await callAnthropicProxy(wrappedPrompt, model);
        else if (provider === 'kimi-cli') rawText = await callKimiCli(wrappedPrompt, model, workdir);
        else if (provider === 'gemini-api') rawText = await callGeminiModel(wrappedPrompt, model);
        else throw new Error(`Unsupported provider: ${provider}`);

        const normalized = normalizeStructuredReviewResult(rawText, mode, {
          provider,
          model,
          fallbackUsed: index > 0,
        });
        normalized.attempts = attempts;
        return normalized;
      } catch (err) {
        const errorText = summarizeText(err.message, 240);
        attempts.push({ provider, model, attempt, error: errorText });
        const retryable = /429|5\d\d|timeout|timed out|ECONNRESET|socket hang up|network/i.test(errorText);
        if (attempt < 2 && retryable) {
          await sleep(1200 * attempt);
          continue;
        }
        break;
      }
    }
  }

  const error = new Error(`All ${mode} providers failed: ${attempts.map((attempt) => `${attempt.provider}/${attempt.model}: ${attempt.error}`).join(' | ')}`);
  error.attempts = attempts;
  throw error;
}

if (process.argv[1] && process.argv[1].endsWith('reviewer.mjs')) {
  const mode = getArg('mode') || 'plan-review';
  const promptFile = getArg('prompt-file');
  const workdir = getArg('workdir') || process.cwd();
  if (!promptFile) {
    console.error('--prompt-file required');
    process.exit(1);
  }
  const prompt = readFileSync(promptFile, 'utf-8');
  executeStructuredReview({ mode, prompt, workdir })
    .then((result) => process.stdout.write(JSON.stringify(result, null, 2)))
    .catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
}
