import { describe, it, expect } from 'vitest';
import { execSync } from 'child_process';
import { writeFileSync, unlinkSync } from 'fs';
import { join } from 'path';

/**
 * ESLint boundary violation tests.
 * 
 * These tests verify that eslint's no-restricted-imports rule catches
 * attempts to import extension-only collectors into server packages.
 */

describe('ESLint no-restricted-imports boundary enforcement', () => {
  const testDir = join(process.cwd(), 'apps/ingestion-api/src');
  const testFile = join(testDir, 'boundary-violation-test.ts');

  it('should catch import of collector-claude-web in ingestion-api', () => {
    const violatingCode = `
import { createClaudeWebCollector } from 'collector-claude-web';

export function badFunction() {
  return createClaudeWebCollector();
}
`;

    writeFileSync(testFile, violatingCode);

    try {
      execSync(`npx eslint "${testFile}"`, {
        cwd: process.cwd(),
        encoding: 'utf-8',
        stdio: 'pipe'
      });
      // If we get here, eslint didn't catch the violation - test fails
      expect.fail('ESLint should have caught the forbidden import');
    } catch (error: any) {
      const output = error.stdout?.toString() || error.stderr?.toString() || '';
      // Verify that eslint caught the no-restricted-imports violation
      expect(output).toContain('no-restricted-imports');
      expect(output).toContain('collector-claude-web');
    } finally {
      try {
        unlinkSync(testFile);
      } catch (_) {
        // Ignore cleanup errors
      }
    }
  });

  it('should catch import of collector-chatgpt-web in ingestion-api', () => {
    const violatingCode = `
import { createChatGPTWebCollector } from 'collector-chatgpt-web';

export function badFunction() {
  return createChatGPTWebCollector();
}
`;

    writeFileSync(testFile, violatingCode);

    try {
      execSync(`npx eslint "${testFile}"`, {
        cwd: process.cwd(),
        encoding: 'utf-8',
        stdio: 'pipe'
      });
      expect.fail('ESLint should have caught the forbidden import');
    } catch (error: any) {
      const output = error.stdout?.toString() || error.stderr?.toString() || '';
      expect(output).toContain('no-restricted-imports');
      expect(output).toContain('collector-chatgpt-web');
    } finally {
      try {
        unlinkSync(testFile);
      } catch (_) {
        // Ignore cleanup errors
      }
    }
  });

  it('should allow import of safe server packages in ingestion-api', () => {
    const safeCode = `
import { withTenant } from 'db';
import { assertNoSecrets } from 'secret-guard';
import { createOpenAIAdapter } from 'adapter-openai';

export function goodFunction() {
  return { withTenant, assertNoSecrets, createOpenAIAdapter };
}
`;

    writeFileSync(testFile, safeCode);

    try {
      const output = execSync(`npx eslint "${testFile}"`, {
        cwd: process.cwd(),
        encoding: 'utf-8',
        stdio: 'pipe'
      });
      // Safe imports should not trigger no-restricted-imports
      expect(output).not.toContain('no-restricted-imports');
    } finally {
      try {
        unlinkSync(testFile);
      } catch (_) {
        // Ignore cleanup errors
      }
    }
  });
});
