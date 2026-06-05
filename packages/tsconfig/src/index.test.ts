import { describe, it, expect } from 'vitest';
import { WORKSPACE_VERSION, getWorkspaceInfo } from './index';

describe('tsconfig placeholder package', () => {
  it('exports workspace version', () => {
    expect(WORKSPACE_VERSION).toBe('0.0.1');
  });

  it('getWorkspaceInfo returns correct structure', () => {
    const info = getWorkspaceInfo();
    expect(info).toHaveProperty('name');
    expect(info).toHaveProperty('version');
    expect(info.name).toBe('ai-account-dashboard');
    expect(info.version).toBe('0.0.1');
  });
});
