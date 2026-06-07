/* global Request, Response */

import { type IngestDependencies, handleIngest } from '../ingest';

export async function POST(request: Request, dependencies: IngestDependencies): Promise<Response> {
  const rawBody = await request.text();
  const result = await handleIngest({ rawBody, headers: request.headers }, dependencies);

  return Response.json(result.body, { status: result.status });
}
