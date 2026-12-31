#!/usr/bin/env node
/**
 * check-template-drift.mjs — keep the shared theme bridge identical everywhere.
 *
 * WHY: all six live-app templates carry the same inline theme-bridge <script>.
 * When that bridge was wrong (it ignored the server-injected class on <html>,
 * so every app in the PrimeThink iframe followed the OS theme instead of the
 * host's), the fix had to land in six files. This guard makes a partial fix a
 * hard failure: if one template's bridge differs from the others, the check
 * fails and names the odd one out.
 *
 * It also asserts each bridge still consults all four signals, so a change that
 * degrades every template uniformly can't slip past the equality check.
 *
 * The sharing manifest is the same kind of invariant: every starter ships one
 * `manifest.json` (the app's roles and what each kind of visitor may do), and a
 * starter with a looser copy, or none, would be shared with fewer rules than the
 * others. The check fails when a copy is missing, differs, or stops denying the
 * AI to anonymous visitors, and when a starter loses its Share button.
 *
 * Run: node scripts/check-template-drift.mjs
 */

import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const TEMPLATES = path.join(ROOT, 'live-app-templates');

// Every signal the bridge must keep consulting. See §1 of the template AGENTS.md.
const REQUIRED = [
  { id: 'query param', re: /location\.search/ },
  // Must READ the class, not merely write it: apply() always touches classList,
  // so only a `contains('dark'|'light')` proves the injected class is consulted.
  { id: "server-injected class on <html> (contains('dark'|'light'))", re: /\.contains\(\s*['"](?:dark|light)['"]\s*\)/ },
  { id: 'OS preference', re: /prefers-color-scheme/ },
  { id: 'pt:theme postMessage', re: /pt:theme/ }
];

/** Pull the inline <script> that contains the theme bridge out of an HTML file. */
function extractBridge(html) {
  const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
  const bridge = scripts.find((s) => /pt:theme/.test(s) || /prefers-color-scheme/.test(s));
  return bridge ? bridge.replace(/^<script\b[^>]*>/i, '').replace(/<\/script>$/i, '') : null;
}

/**
 * Normalise for comparison: drop comments (they are allowed to differ per
 * template) and collapse all whitespace, so only the logic is compared.
 */
function normalise(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ')
    .replace(/\s+/g, ' ')
    .trim();
}

const dirs = (await readdir(TEMPLATES, { withFileTypes: true }))
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

const errors = [];
const warnings = [];
const bridges = new Map(); // template name -> normalised source bridge

for (const name of dirs) {
  const file = path.join(TEMPLATES, name, 'index.html');
  let html;
  try {
    html = await readFile(file, 'utf8');
  } catch {
    errors.push(`${name}: no index.html`);
    continue;
  }
  const bridge = extractBridge(html);
  if (!bridge) {
    errors.push(`${name}/index.html: no theme-bridge <script> found`);
    continue;
  }
  for (const req of REQUIRED) {
    if (!req.re.test(bridge)) {
      errors.push(`${name}/index.html: theme bridge no longer checks ${req.id}`);
    }
  }
  bridges.set(name, normalise(bridge));

  // dist/ is build output. A dist bridge that differs from its own source means
  // the template was edited but never rebuilt — a warning, not a failure, since
  // rebuilding is the fix and dist may legitimately be absent.
  const distFile = path.join(TEMPLATES, name, 'dist', 'index.html');
  try {
    const distBridge = extractBridge(await readFile(distFile, 'utf8'));
    if (distBridge && normalise(distBridge) !== normalise(bridge)) {
      warnings.push(`${name}/dist/index.html bridge is stale — run \`npm run build\` in ${name}/`);
    }
  } catch {
    /* no dist/ — nothing to compare */
  }
}

// Compare every source bridge against the majority variant.
if (bridges.size > 1) {
  const counts = new Map();
  for (const code of bridges.values()) counts.set(code, (counts.get(code) || 0) + 1);
  const [majority] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  const odd = [...bridges.entries()].filter(([, code]) => code !== majority).map(([name]) => name);
  if (odd.length) {
    errors.push(
      `theme bridge differs between templates — odd one(s) out: ${odd.join(', ')}\n` +
        `  ${counts.size} distinct variants across ${bridges.size} templates.\n` +
        '  The bridge is a shared invariant: fix it in every live-app-templates/*/index.html.'
    );
  }
}

// The sharing manifest. The compiled starter keeps it in public/, which Vite copies
// to dist/ beside index.html; the others keep it beside index.html.
const manifests = new Map(); // template name -> manifest text
for (const name of dirs) {
  let text = null;
  for (const place of ['manifest.json', path.join('public', 'manifest.json')]) {
    try {
      text = await readFile(path.join(TEMPLATES, name, place), 'utf8');
      break;
    } catch {
      /* try the next place */
    }
  }
  if (text === null) {
    errors.push(`${name}: no manifest.json (the app's sharing rules)`);
    continue;
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    errors.push(`${name}: manifest.json is not valid JSON (${error.message})`);
    continue;
  }
  manifests.set(name, JSON.stringify(manifest));
  const gates = manifest.capabilities || {};
  for (const capability of ['llm.chat', 'llm.search', 'llm.media']) {
    if (JSON.stringify(gates[capability]) !== '{"auth.type":{"_neq":"anonymous"}}') {
      errors.push(`${name}: manifest.json no longer denies ${capability} to anonymous visitors`);
    }
  }
  for (const role of ['manager', 'client']) {
    if (!manifest.roles || !manifest.roles[role]) errors.push(`${name}: manifest.json has no ${role} role`);
  }
}
if (manifests.size > 1) {
  const counts = new Map();
  for (const text of manifests.values()) counts.set(text, (counts.get(text) || 0) + 1);
  const [majority] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  const odd = [...manifests.entries()].filter(([, text]) => text !== majority).map(([name]) => name);
  if (odd.length) {
    errors.push(`manifest.json differs between templates: odd one(s) out: ${odd.join(', ')}`);
  }
}

// The Share button: it must feature-detect the dialog, or it throws where PrimeThink has none.
for (const name of dirs) {
  const sources = [];
  for (const place of ['index.html', path.join('src', 'components', 'ShareButton.jsx'), path.join('src', 'lib', 'pt-share.js')]) {
    try {
      sources.push(await readFile(path.join(TEMPLATES, name, place), 'utf8'));
    } catch {
      /* not every starter has every file */
    }
  }
  const source = sources.join('\n');
  if (!/share\.openDialog\(\)/.test(source)) {
    errors.push(`${name}: no Share button calling pt.share.openDialog()`);
  } else if (!/typeof [\w.?]*openDialog\s*[!=]==\s*'function'/.test(source) || !/getAccess\(\)/.test(source)) {
    errors.push(`${name}: the Share button must check that pt.share.openDialog exists and ask pt.getAccess()`);
  }
}

if (warnings.length) {
  console.error('Template drift warnings:');
  warnings.forEach((w) => console.error(`- ${w}`));
  console.error('');
}

if (errors.length) {
  console.error('Template drift check FAILED:');
  errors.forEach((e) => console.error(`- ${e}`));
  process.exit(1);
}

console.log(
  `Template drift check passed: ${bridges.size} templates share one theme bridge (all four signals present), ` +
    'one sharing manifest and a Share button' +
    (warnings.length ? `, ${warnings.length} warning(s) above` : '') +
    '.'
);
