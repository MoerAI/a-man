/* global Request, Response */
import { getPollRuntime } from '../../../../server/runtime';
import { handlePollCron, type PollPayload } from '../../../../server/poll';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  const body = await readJson(request);
  const response = await handlePollCron({ headers: request.headers, body }, getPollRuntime());
  return Response.json(response.body, { status: response.status });
}

async function readJson(request: Request): Promise<PollPayload | null> {
  try {
    return (await request.json()) as PollPayload;
  } catch {
    return null;
  }
}
