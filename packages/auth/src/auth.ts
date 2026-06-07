import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { organization, twoFactor } from 'better-auth/plugins';

export type AuthSession = {
  readonly user?: {
    readonly id?: string;
    readonly email?: string;
  } | null;
  readonly session?: {
    readonly activeOrganizationId?: string | null;
  } | null;
};

export type TenantSession = {
  readonly tenantId: string;
  readonly userId: string;
};

export type BetterAuthLike = {
  readonly api: {
    readonly getSession: (input: { headers: globalThis.Headers }) => Promise<AuthSession | null>;
  };
};

export type CreateAuthOptions = {
  readonly drizzleDb: unknown;
  readonly secret: string;
  readonly baseURL?: string;
};

export class UnauthorizedError extends Error {
  constructor(message = 'UNAUTHORIZED') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export function createAuth(options: CreateAuthOptions): BetterAuthLike {
  return betterAuth({
    baseURL: options.baseURL,
    secret: options.secret,
    database: drizzleAdapter(options.drizzleDb as never, {
      provider: 'pg',
    }),
    emailAndPassword: {
      enabled: true,
    },
    plugins: [organization(), twoFactor()],
  }) as unknown as BetterAuthLike;
}

export async function resolveTenantFromSession(session: AuthSession | null): Promise<TenantSession | null> {
  const tenantId = session?.session?.activeOrganizationId;
  const userId = session?.user?.id;

  if (!tenantId || !userId) {
    return null;
  }

  return { tenantId, userId };
}

export async function requireTenant(input: {
  readonly auth: BetterAuthLike;
  readonly headers: globalThis.Headers;
}): Promise<TenantSession> {
  const session = await input.auth.api.getSession({ headers: input.headers });
  const tenant = await resolveTenantFromSession(session);

  if (!tenant) {
    throw new UnauthorizedError();
  }

  return tenant;
}
