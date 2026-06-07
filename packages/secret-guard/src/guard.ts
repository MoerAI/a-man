/**
 * Secret-shape egress denylist (G1)
 * Scans payloads recursively for secret-like tokens before egress.
 * Conservative scanner with safe defaults and explicit allowlist handling.
 */

/**
 * Canonical secret patterns to detect.
 * Each pattern is a prefix that indicates a likely secret token.
 */
const SECRET_PATTERNS = [
  'sk-ant-', // Anthropic API keys
  'sk-', // Anthropic project keys
  'sess-', // Session tokens
  'eyJ', // JWT tokens (base64 starts with eyJ)
  'ya29.', // Google OAuth tokens
  '1//', // Google OAuth refresh tokens
  'AIza', // Google API keys
  'ghp_', // GitHub personal access tokens
  'gho_', // GitHub OAuth tokens
];

export interface SecretMatch {
  pattern: string;
  location?: string;
}

export interface ScanResult {
  found: boolean;
  matches: SecretMatch[];
}

export interface GuardOptions {
  allowlist?: string[];
}

export interface PreSendGuardResult {
  block: boolean;
  payload?: unknown;
  reason?: string;
}

/**
 * Custom error class for secret leak detection.
 * Structured to avoid logging raw secret bytes.
 */
export class SecretLeakError extends Error {
  found: boolean;
  matches: SecretMatch[];

  constructor(matches: SecretMatch[]) {
    const matchCount = matches.length;
    const patterns = [...new Set(matches.map((m) => m.pattern))].join(', ');
    super(
      `Secret-shape detected in payload: ${matchCount} match(es) for patterns [${patterns}]. Payload blocked.`,
    );
    this.name = 'SecretLeakError';
    this.found = true;
    this.matches = matches;
  }
}

/**
 * Recursively scans a payload for secret-like patterns.
 * Returns found:true and a list of matches if any secrets are detected.
 * Respects caller-provided allowlist.
 */
export function containsSecretShape(
  payload: unknown,
  options: GuardOptions = {},
): ScanResult {
  const matches: SecretMatch[] = [];
  const allowlist = new Set(options.allowlist || []);

  function scan(value: unknown, path: string = 'root'): void {
    if (value === null || value === undefined) {
      return;
    }

    // String check: look for secret patterns
    if (typeof value === 'string') {
      for (const pattern of SECRET_PATTERNS) {
        if (value.includes(pattern)) {
          // Check if this match is covered by an allowlist entry
          let isAllowed = false;
          for (const allowedPattern of allowlist) {
            if (value.includes(allowedPattern)) {
              isAllowed = true;
              break;
            }
          }

          if (!isAllowed) {
            matches.push({ pattern, location: path });
          }
        }
      }
      return;
    }

    // Array recursion
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        scan(item, `${path}[${index}]`);
      });
      return;
    }

    // Object recursion
    if (typeof value === 'object') {
      Object.entries(value).forEach(([key, val]) => {
        scan(val, `${path}.${key}`);
      });
      return;
    }

    // Primitives (number, boolean, etc.) are safe
  }

  scan(payload);

  return {
    found: matches.length > 0,
    matches,
  };
}

/**
 * Asserts that a payload contains no secret shapes.
 * Throws SecretLeakError if secrets are detected.
 * Error message is structured to avoid logging raw secret bytes.
 */
export function assertNoSecrets(payload: unknown, options: GuardOptions = {}): void {
  const result = containsSecretShape(payload, options);
  if (result.found) {
    throw new SecretLeakError(result.matches);
  }
}

/**
 * Pre-send guard for client-side payload validation.
 * Returns a structured result indicating whether the payload should be blocked.
 * If blocked, does not return the payload (prevents accidental egress).
 */
export function preSendGuard(
  payload: unknown,
  options: GuardOptions = {},
): PreSendGuardResult {
  const result = containsSecretShape(payload, options);

  if (result.found) {
    const patterns = [...new Set(result.matches.map((m) => m.pattern))].join(', ');
    return {
      block: true,
      reason: `Payload contains secret-like patterns: [${patterns}]`,
    };
  }

  return {
    block: false,
    payload,
  };
}
