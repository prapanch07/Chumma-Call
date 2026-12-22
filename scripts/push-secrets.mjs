#!/usr/bin/env node
/**
 * Upload the secrets from .env to the deployed Worker (`wrangler secret bulk`, JSON on stdin).
 * Prints key names only, never values.
 *
 *   npm run secrets
 *
 * Skipped on purpose:
 *  - PUBLIC_BASE_URL / PORT: local-tunnel settings; the deployed Worker uses its own URL.
 *  - Keys set in wrangler.jsonc "vars" (a secret with the same name would conflict).
 */
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const SKIP = new Set(['PUBLIC_BASE_URL', 'PORT', 'GEMINI_MODEL', 'CHARACTER_PROFANITY', 'LOG_LEVEL']);
const REQUIRED = ['PLIVO_AUTH_ID', 'PLIVO_AUTH_TOKEN', 'PLIVO_PHONE_NUMBER', 'GEMINI_API_KEY', 'ELEVENLABS_API_KEY', 'ELEVENLABS_VOICE_ID'];

let text;
try {
  text = readFileSync(new URL('../.env', import.meta.url), 'utf8');
} catch {
  console.error('No .env file found next to package.json.');
  process.exit(1);
}

const secrets = {};
for (const line of text.split(/\r?\n/)) {
  const m = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
  if (!m) continue;
  let [, key, value] = m;
  value = value.replace(/^(['"])(.*)\1$/, '$2');
  if (!value || SKIP.has(key)) continue;
  secrets[key] = value;
}

const missing = REQUIRED.filter((k) => !secrets[k]);
if (missing.length) {
  console.error(`Missing in .env: ${missing.join(', ')}`);
  process.exit(1);
}
if (!secrets.DASHBOARD_TOKEN) {
  console.log('Note: no DASHBOARD_TOKEN, so anyone with the Worker URL can place calls. Keep the URL private.');
} else if (secrets.DASHBOARD_TOKEN.length < 12) {
  console.error('DASHBOARD_TOKEN is too short: use at least 12 characters (anyone who guesses it can place calls).');
  process.exit(1);
}

console.log(`Uploading ${Object.keys(secrets).length} secrets: ${Object.keys(secrets).join(', ')}`);
const r = spawnSync('npx', ['wrangler', 'secret', 'bulk'], { input: JSON.stringify(secrets), stdio: ['pipe', 'inherit', 'inherit'] });
process.exit(r.status ?? 1);
