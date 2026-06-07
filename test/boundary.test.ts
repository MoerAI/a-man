import { describe, it, expect } from 'vitest';
import { execSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Tier-isolation boundary tests for G2.
 * 
 * These tests verify that extension-only collectors (collector-claude-web, collector-chatgpt-web)
 * cannot be imported into server/web layers (apps/ingestion-api, packages/adapters, core packages).
 * 
 * Failures in these tests indicate a security/architecture violation that must be fixed before
 * any code can be merged.
 */

describe('Tier-Isolation Boundaries (G2)', () => {
  describe('dependency-cruiser enforcement', () => {
    it('should pass dependency-cruiser boundary checks', () => {
      try {
        const output = execSync('pnpm boundary', {
          cwd: process.cwd(),
          encoding: 'utf-8',
          stdio: 'pipe'
        });
        // If no violations, output will be empty or contain only info messages
        expect(output).toBeDefined();
      } catch (error: any) {
        // dependency-cruiser exits with code 1 on violations
        const stderr = error.stderr?.toString() || '';
        const stdout = error.stdout?.toString() || '';
        const output = stdout + stderr;
        
        // Fail with detailed error message showing which boundaries were violated
        expect(output).not.toContain('no-extension-collectors-in-server');
        expect(output).not.toContain('no-extension-collectors-in-adapters');
        expect(output).not.toContain('no-extension-collectors-in-core');
      }
    });
  });

  describe('eslint no-restricted-imports enforcement', () => {
    it('should have no-restricted-imports rules configured for server packages', () => {
      const eslintConfig = readFileSync(
        join(process.cwd(), 'eslint.config.js'),
        'utf-8'
      );
      
      // Verify that eslint config includes no-restricted-imports rules
      expect(eslintConfig).toContain('no-restricted-imports');
      expect(eslintConfig).toContain('collector-claude-web');
      expect(eslintConfig).toContain('collector-chatgpt-web');
      expect(eslintConfig).toContain('apps/ingestion-api');
    });

    it('should have no-restricted-imports rules configured for adapter packages', () => {
      const eslintConfig = readFileSync(
        join(process.cwd(), 'eslint.config.js'),
        'utf-8'
      );
      
      expect(eslintConfig).toContain('packages/adapters');
      expect(eslintConfig).toContain('Extension-only collectors cannot be imported into adapter packages');
    });

    it('should have no-restricted-imports rules configured for core packages', () => {
      const eslintConfig = readFileSync(
        join(process.cwd(), 'eslint.config.js'),
        'utf-8'
      );
      
      expect(eslintConfig).toContain('adapter-core|db|hmac|secret-guard|poll-governor|auth|crypto');
      expect(eslintConfig).toContain('Extension-only collectors cannot be imported into core packages');
    });
  });

  describe('dependency-cruiser config validation', () => {
    it('should have dependency-cruiser config file', () => {
      const configPath = join(process.cwd(), '.dependency-cruiserrc.json');
      const config = JSON.parse(readFileSync(configPath, 'utf-8'));
      
      expect(config).toBeDefined();
      expect(config.forbidden).toBeDefined();
      expect(Array.isArray(config.forbidden)).toBe(true);
    });

    it('should define no-extension-collectors-in-server rule', () => {
      const configPath = join(process.cwd(), '.dependency-cruiserrc.json');
      const config = JSON.parse(readFileSync(configPath, 'utf-8'));
      
      const rule = config.forbidden.find((r: any) => r.name === 'no-extension-collectors-in-server');
      expect(rule).toBeDefined();
      expect(rule?.severity).toBe('error');
      expect(rule?.from.path).toContain('apps/ingestion-api');
      expect(rule?.to.path).toContain('collector');
    });

    it('should define no-extension-collectors-in-adapters rule', () => {
      const configPath = join(process.cwd(), '.dependency-cruiserrc.json');
      const config = JSON.parse(readFileSync(configPath, 'utf-8'));
      
      const rule = config.forbidden.find((r: any) => r.name === 'no-extension-collectors-in-adapters');
      expect(rule).toBeDefined();
      expect(rule?.severity).toBe('error');
      expect(rule?.from.path).toContain('packages/adapters');
    });

    it('should define no-extension-collectors-in-core rule', () => {
      const configPath = join(process.cwd(), '.dependency-cruiserrc.json');
      const config = JSON.parse(readFileSync(configPath, 'utf-8'));
      
      const rule = config.forbidden.find((r: any) => r.name === 'no-extension-collectors-in-core');
      expect(rule).toBeDefined();
      expect(rule?.severity).toBe('error');
      expect(rule?.from.path).toContain('adapter-core');
      expect(rule?.from.path).toContain('db');
      expect(rule?.from.path).toContain('hmac');
    });
  });

  describe('turbo.json boundary task', () => {
    it('should have boundary task configured', () => {
      const turboConfig = JSON.parse(
        readFileSync(join(process.cwd(), 'turbo.json'), 'utf-8')
      );
      
      expect(turboConfig.tasks.boundary).toBeDefined();
      expect(turboConfig.tasks.boundary.cache).toBe(false);
    });
  });

  describe('package.json boundary script', () => {
    it('should have boundary script configured', () => {
      const pkgJson = JSON.parse(
        readFileSync(join(process.cwd(), 'package.json'), 'utf-8')
      );
      
      expect(pkgJson.scripts.boundary).toBeDefined();
      expect(pkgJson.scripts.boundary).toContain('depcruise');
      expect(pkgJson.scripts.boundary).toContain('.dependency-cruiserrc.json');
    });
  });

  describe('boundary violation scenarios', () => {
    it('should document that importing collector-claude-web in ingestion-api is forbidden', () => {
      // This is a documentation test - it verifies the rule exists
      // Actual violation would be caught by dependency-cruiser at runtime
      const configPath = join(process.cwd(), '.dependency-cruiserrc.json');
      const config = JSON.parse(readFileSync(configPath, 'utf-8'));
      
      const rule = config.forbidden.find((r: any) => r.name === 'no-extension-collectors-in-server');
      expect(rule?.comment).toContain('Extension-only collectors');
      expect(rule?.comment).toContain('ingestion-api');
    });

    it('should document that importing collector-chatgpt-web in adapters is forbidden', () => {
      const configPath = join(process.cwd(), '.dependency-cruiserrc.json');
      const config = JSON.parse(readFileSync(configPath, 'utf-8'));
      
      const rule = config.forbidden.find((r: any) => r.name === 'no-extension-collectors-in-adapters');
      expect(rule?.comment).toContain('Extension-only collectors');
      expect(rule?.comment).toContain('adapter');
    });

    it('should document that importing extension collectors in core packages is forbidden', () => {
      const configPath = join(process.cwd(), '.dependency-cruiserrc.json');
      const config = JSON.parse(readFileSync(configPath, 'utf-8'));
      
      const rule = config.forbidden.find((r: any) => r.name === 'no-extension-collectors-in-core');
      expect(rule?.comment).toContain('Extension-only collectors');
      expect(rule?.comment).toContain('core');
    });
  });
});
