#!/usr/bin/env node
// scripts/docs-check.mjs — dependency-free docs validator
// Checks: file existence, required keywords, internal link targets

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(__filename), '..');

const errors = [];

// ── 1. Required files ──────────────────────────────────────────────────────
const REQUIRED_FILES = [
  'README.md',
  'docs/self-hosting.md',
  'docs/gemini-gcp-setup.md',
  'docs/provider-tiers.md',
  'docs/license-and-open-core.md',
  'LICENSE',
];

for (const f of REQUIRED_FILES) {
  const abs = resolve(ROOT, f);
  if (!existsSync(abs)) {
    errors.push(`Missing required file: ${f}`);
  }
}

// Bail early if files are missing — keyword/link checks need the content
if (errors.length > 0) {
  report(errors);
}

// ── 2. Required keywords ───────────────────────────────────────────────────
// Read all markdown content (concatenated, lowercase) for global keyword checks
const mdFiles = REQUIRED_FILES.filter((f) => f.endsWith('.md'));
const mdContents = new Map();

for (const f of mdFiles) {
  mdContents.set(f, readFileSync(resolve(ROOT, f), 'utf8'));
}

const allText = [...mdContents.values()].join('\n');
const allTextLower = allText.toLowerCase();

const GLOBAL_KEYWORDS = [
  { label: 'self-host', test: () => allTextLower.includes('self-host') },
  { label: 'Service Usage Consumer', test: () => allText.includes('Service Usage Consumer') },
  { label: 'Monitoring Viewer', test: () => allText.includes('Monitoring Viewer') },
  { label: 'best-effort', test: () => allTextLower.includes('best-effort') },
  { label: 'AGPL', test: () => allText.includes('AGPL') },
  { label: 'consent', test: () => allTextLower.includes('consent') },
  {
    label: 'kill switch / kill-switch',
    test: () => allTextLower.includes('kill switch') || allTextLower.includes('kill-switch'),
  },
  { label: 'hybrid trust', test: () => allTextLower.includes('hybrid trust') },
];

for (const kw of GLOBAL_KEYWORDS) {
  if (!kw.test()) {
    errors.push(`Missing keyword across docs: "${kw.label}"`);
  }
}

// ChatGPT Plus section must contain BOTH "best-effort" AND ("ToS" OR "terms of service")
// Search for the section in all markdown files
let chatgptSectionFound = false;
for (const [file, content] of mdContents) {
  // Look for any section/paragraph mentioning ChatGPT Plus
  const lower = content.toLowerCase();
  const idx = lower.indexOf('chatgpt plus');
  if (idx === -1) continue;
  chatgptSectionFound = true;

  // Take a generous window around the mention (up to 2000 chars after)
  const sectionSlice = content.slice(Math.max(0, idx - 200), idx + 2000);
  const sectionLower = sectionSlice.toLowerCase();
  const hasBestEffort = sectionLower.includes('best-effort');
  const hasTos = sectionLower.includes('tos') || sectionLower.includes('terms of service');

  if (!hasBestEffort) {
    errors.push(`ChatGPT Plus section (in ${file}) missing "best-effort"`);
  }
  if (!hasTos) {
    errors.push(`ChatGPT Plus section (in ${file}) missing "ToS" or "terms of service"`);
  }
}
if (!chatgptSectionFound) {
  errors.push('No ChatGPT Plus section found in any markdown file');
}

// ── 3. Internal link validation ────────────────────────────────────────────
// Also scan LICENSE (non-md) — skip; only scan .md files
const LINK_PATTERN = /\]\(([^)]+)\)/g;

function collectMarkdownFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git') {
      results.push(...collectMarkdownFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      results.push(full);
    }
  }
  return results;
}

// Scan all markdown files in ROOT + docs/
const allMdFiles = [
  ...collectMarkdownFiles(resolve(ROOT, 'docs')),
  resolve(ROOT, 'README.md'),
];

for (const mdFile of allMdFiles) {
  if (!existsSync(mdFile)) continue;
  const content = readFileSync(mdFile, 'utf8');
  const fileDir = dirname(mdFile);
  let match;

  LINK_PATTERN.lastIndex = 0;
  while ((match = LINK_PATTERN.exec(content)) !== null) {
    let target = match[1].trim();

    // Skip external links
    if (/^https?:\/\//i.test(target) || /^mailto:/i.test(target)) continue;

    // Skip pure anchors
    if (target.startsWith('#')) continue;

    // Strip anchor suffix
    const hashIdx = target.indexOf('#');
    if (hashIdx !== -1) {
      target = target.slice(0, hashIdx);
    }

    // Strip query string
    const qIdx = target.indexOf('?');
    if (qIdx !== -1) {
      target = target.slice(0, qIdx);
    }

    if (!target) continue;

    // Resolve relative to the file's directory
    const resolved = resolve(fileDir, target);
    if (!existsSync(resolved)) {
      const rel = relative(ROOT, mdFile).replace(/\\/g, '/');
      errors.push(`Broken internal link in ${rel}: "${match[1]}" -> file not found: ${relative(ROOT, resolved).replace(/\\/g, '/')}`);
    }
  }
}

// ── Report ─────────────────────────────────────────────────────────────────
report(errors);

function report(errs) {
  if (errs.length > 0) {
    console.error('docs:check FAILED\n');
    for (const e of errs) {
      console.error(`  ✗ ${e}`);
    }
    console.error(`\n${errs.length} error(s) found.`);
    process.exit(1);
  } else {
    console.log('docs:check passed');
    process.exit(0);
  }
}
