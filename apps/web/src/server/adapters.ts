import { createAnthropicAdapter } from 'adapter-anthropic';
import type { ProviderAdapter } from 'adapter-core';
import { createGeminiAdapter } from 'adapter-gemini';
import { createGlmAdapter } from 'adapter-glm';
import { createKimiAdapter } from 'adapter-kimi';
import { createOpenAIAdapter } from 'adapter-openai';
import type { Account } from 'db';
import type { PollGovernor } from 'poll-governor';
import type { NormalizedMetric } from 'shared-schema';

export function createServerAdapters(input: {
  account: Account;
  governor: PollGovernor<NormalizedMetric[]>;
}): ProviderAdapter[] {
  const config = { accountId: input.account.accountId, governor: input.governor };

  switch (input.account.provider) {
    case 'openai':
      return [createOpenAIAdapter(config)];
    case 'anthropic':
      return [createAnthropicAdapter(config)];
    case 'gemini':
      return [createGeminiAdapter({ ...config, projectId: input.account.accountId })];
    case 'kimi':
      return [createKimiAdapter(config)];
    case 'glm':
      return [createGlmAdapter(config)];
    default:
      return [];
  }
}
