#!/usr/bin/env node
/**
 * Gemini 3.1 Pro API caller for Cody planning/review stages.
 * 
 * Usage:
 *   node gemini.mjs --prompt "text" [--temperature 0.3] [--max-tokens 16000]
 *   echo "prompt text" | node gemini.mjs --stdin
 *   node gemini.mjs --file /path/to/prompt.md
 * 
 * Env: GEMINI_API_KEY
 */

import { readFileSync } from 'fs';

const args = process.argv.slice(2);
const getArg = (name) => {
  const idx = args.indexOf(`--${name}`);
  return idx !== -1 ? args[idx + 1] : null;
};
const hasFlag = (name) => args.includes(`--${name}`);

const temperature = parseFloat(getArg('temperature') || '0.3');
const maxTokens = parseInt(getArg('max-tokens') || '16000');
const model = getArg('model') || 'gemini-3.1-pro-preview';

let prompt;
if (hasFlag('stdin')) {
  prompt = readFileSync('/dev/stdin', 'utf-8');
} else if (getArg('file')) {
  prompt = readFileSync(getArg('file'), 'utf-8');
} else if (getArg('prompt')) {
  prompt = getArg('prompt');
} else {
  console.error('Usage: node gemini.mjs --prompt "text" | --file path | --stdin');
  process.exit(1);
}

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.error('GEMINI_API_KEY not set');
  process.exit(1);
}

const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

const body = {
  contents: [{ parts: [{ text: prompt }] }],
  generationConfig: {
    temperature,
    maxOutputTokens: maxTokens,
  },
};

try {
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const err = await resp.text();
    console.error(`Gemini API error (${resp.status}): ${err}`);
    process.exit(1);
  }

  const data = await resp.json();
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
  
  if (!text) {
    console.error('No text in Gemini response:', JSON.stringify(data, null, 2));
    process.exit(1);
  }

  process.stdout.write(text);
} catch (err) {
  console.error('Gemini API call failed:', err.message);
  process.exit(1);
}
