import type { z } from 'zod';

import type { PushHeadersSchema } from './contract';

export type PushHeaders = z.infer<typeof PushHeadersSchema>;

export type HmacSignature = {
  timestamp: number;
  v1: string;
};

export type RawBody = string | Buffer | Uint8Array;

export type HmacSecret = string | Buffer | Uint8Array;
