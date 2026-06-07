import { createMemoryTenantStore } from 'db';
import { createPollGovernor } from 'poll-governor';
import type { NormalizedMetric } from 'shared-schema';

import { createServerAdapters } from './adapters';
import type { PollDependencies } from './poll';

const store = createMemoryTenantStore();
const governor = createPollGovernor<NormalizedMetric[]>();

export function getPollRuntime(): PollDependencies {
  return {
    store,
    cronSecret: process.env.WEB_CRON_SECRET ?? '',
    credentials: {
      async get() {
        return undefined;
      },
    },
    governor,
    createAdapters: ({ account }) => createServerAdapters({ account, governor }),
  };
}
