/**
 * Dependency-free redaction layer for log objects and strings.
 * Reuses secret-guard's containsSecretShape for secret-shape detection.
 * Provides optional pino-compatible redaction paths for later wiring.
 */

import { containsSecretShape } from 'secret-guard';

/** Keys whose string values are always redacted regardless of shape. */
const SENSITIVE_KEY_PATTERN =
  /^(cookie|token|secret|authorization|password|apikey|api_key|credential)$/i;

/** Patterns in raw strings that indicate bearer/cookie content. */
const BEARER_PATTERN = /^Bearer\s/i;
const COOKIE_ASSIGN_PATTERN = /\w+=\w+/;

export interface RedactOptions {
  replacement?: string;
}

/**
 * Redacts a single string if it contains a secret shape (via secret-guard)
 * or a raw cookie/bearer pattern.
 * Returns the replacement if redacted, otherwise returns the original string.
 */
export function redactString(s: string, opts?: RedactOptions): string {
  const replacement = opts?.replacement ?? '[REDACTED]';

  // Check secret-guard shapes (sk-ant-, eyJ, ya29., ghp_, etc.)
  if (containsSecretShape(s).found) {
    return replacement;
  }

  // Check bearer token pattern
  if (BEARER_PATTERN.test(s)) {
    return replacement;
  }

  // Check cookie assignment pattern (key=value with semicolons or path)
  if (COOKIE_ASSIGN_PATTERN.test(s) && /[;/]/.test(s)) {
    return replacement;
  }

  return s;
}

/**
 * Deep-clones and returns a structurally-identical value where any string
 * containing a secret shape is replaced by the replacement string.
 * Also redacts by key name: keys matching the sensitive key pattern have
 * their string values replaced regardless of shape.
 * Never mutates the input. Non-string primitives pass through.
 */
export function redact(value: unknown, opts?: RedactOptions): unknown {
  const replacement = opts?.replacement ?? '[REDACTED]';

  return redactValue(value, replacement, undefined);
}

function redactValue(
  value: unknown,
  replacement: string,
  parentKey: string | undefined,
): unknown {
  // Null/undefined pass through
  if (value === null || value === undefined) {
    return value;
  }

  // String values: check key-name first, then content
  if (typeof value === 'string') {
    // If the parent key is sensitive, always redact string values
    if (parentKey !== undefined && SENSITIVE_KEY_PATTERN.test(parentKey)) {
      return replacement;
    }
    return redactString(value, { replacement });
  }

  // Non-string primitives pass through
  if (typeof value !== 'object') {
    return value;
  }

  // Arrays: recurse each element
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, replacement, undefined));
  }

  // Objects: recurse each property with key context
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    result[key] = redactValue(val, replacement, key);
  }
  return result;
}

/**
 * Returns a list of common pino redaction paths for later pino wiring.
 * No pino import is needed to produce this array.
 */
export function pinoRedactionPaths(): string[] {
  return [
    '*.authorization',
    '*.cookie',
    '*.token',
    '*.secret',
    '*.password',
    '*.apikey',
    '*.api_key',
    '*.credential',
    'req.headers.cookie',
    'req.headers.authorization',
    'req.headers.x-api-key',
    'res.headers.set-cookie',
  ];
}
