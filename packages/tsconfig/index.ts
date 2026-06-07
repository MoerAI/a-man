/**
 * Package entry point referenced by package.json "main".
 * Re-exports the placeholder API from src to prove workspace resolution.
 */

export { WORKSPACE_VERSION, getWorkspaceInfo } from './src/index';
