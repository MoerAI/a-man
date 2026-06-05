/**
 * Placeholder package to verify workspace resolution.
 * This package serves as a proof-of-concept for the monorepo structure.
 */

export const WORKSPACE_VERSION = '0.0.1';

export function getWorkspaceInfo(): { name: string; version: string } {
  return {
    name: 'ai-account-dashboard',
    version: WORKSPACE_VERSION,
  };
}
