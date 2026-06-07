/**
 * EXAMPLE: This file demonstrates what a boundary violation would look like.
 * This is NOT actual code - it's a fixture to show what the boundary rules prevent.
 * 
 * If someone tried to import collector-claude-web into apps/ingestion-api,
 * the eslint no-restricted-imports rule would catch it and fail the build.
 */

// ❌ THIS WOULD BE CAUGHT BY ESLINT no-restricted-imports:
// import { createClaudeWebCollector } from 'collector-claude-web';
// 
// Error: Extension-only collectors cannot be imported into server packages.
// These are designed for browser extension runtime only.

// ❌ THIS WOULD BE CAUGHT BY ESLINT no-restricted-imports:
// import { createChatGPTWebCollector } from 'collector-chatgpt-web';
//
// Error: Extension-only collectors cannot be imported into adapter packages.
// Adapters are server-side only.

// ✅ ALLOWED: Importing server-safe packages
// import { createOpenAIAdapter } from 'adapter-openai';
// import { withTenant } from 'db';
// import { assertNoSecrets } from 'secret-guard';
