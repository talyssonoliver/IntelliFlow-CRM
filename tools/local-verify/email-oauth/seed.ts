/**
 * Made-up workspaces for the MVP-001 email run: a confirmed user in the local Supabase, a tenant
 * and workspace in the run's own database, a live session, and leads through the API. Test tooling
 * only; every name, address and password here is invented, and the database must be the local one.
 */
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { assertLocalDatabase, type SupabaseLocal } from './config';

// The API's own dependencies (not hoisted to the repository root by pnpm).
const apiRequire = createRequire(path.resolve(process.cwd(), 'apps/api/package.json'));
const { createClient } = apiRequire(
  '@supabase/supabase-js'
) as typeof import('@supabase/supabase-js');
const { PrismaClient } = apiRequire('@intelliflow/db') as {
  PrismaClient: new (options: unknown) => any;
};

export type Plan = 'PARTNER_FREE' | 'STARTER';

export interface Workspace {
  slug: string;
  name: string;
  plan: Plan;
}

export interface TestUser {
  userId: string;
  tenantId: string;
  email: string;
  accessToken: string;
  refreshToken: string;
  sessionId: string;
  expiresAt: number;
}

export const QA_DOMAIN = 'qa.intelliflow.test';

/** The run's database: a stand-in `auth.sessions`, which the API checks for a live sign-in. */
const AUTH_SESSIONS_DDL = `
  CREATE SCHEMA IF NOT EXISTS auth;
  CREATE TABLE IF NOT EXISTS auth.sessions (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz,
    refreshed_at timestamp,
    user_agent text,
    ip inet,
    not_after timestamptz
  )`;

export class Seeder {
  private readonly admin;
  private readonly anon;
  private readonly prisma;
  private readonly createdAuthUsers: string[] = [];

  constructor(
    private readonly databaseUrl: string,
    supabase: SupabaseLocal,
    private readonly apiUrl: string
  ) {
    assertLocalDatabase(databaseUrl);
    const options = { auth: { autoRefreshToken: false, persistSession: false } };
    this.admin = createClient(supabase.url, supabase.serviceRoleKey, options);
    this.anon = createClient(supabase.url, supabase.anonKey, options);
    this.prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  }

  async prepare(): Promise<void> {
    for (const statement of AUTH_SESSIONS_DDL.split(';')) {
      if (statement.trim()) await this.prisma.$executeRawUnsafe(statement);
    }
  }

  /** A confirmed user, the owner of a tenant, with a live session. */
  async user(workspace: Workspace, label: string): Promise<TestUser> {
    const email = `e2e-${label}-${randomBytes(3).toString('hex')}@${QA_DOMAIN}`;
    // A fresh random password per user; the suffix only satisfies the complexity rule.
    const password = `${randomBytes(18).toString('base64url')}aA1!`;
    const { data, error } = await this.admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { onboarding_completed: true },
    });
    if (error || !data.user) throw error ?? new Error('createUser returned no user');
    this.createdAuthUsers.push(data.user.id);
    const tenantId = await this.tenantAndUser(workspace, data.user.id, email);
    const signedIn = await this.anon.auth.signInWithPassword({ email, password });
    if (signedIn.error || !signedIn.data.session) {
      throw signedIn.error ?? new Error('sign-in failed');
    }
    const session = signedIn.data.session;
    const claims = JSON.parse(
      Buffer.from(session.access_token.split('.')[1]!, 'base64url').toString('utf8')
    ) as { session_id?: string };
    if (!claims.session_id) throw new Error('the access token names no session');
    await this.prisma.$executeRaw`
      INSERT INTO auth.sessions (id, user_id, not_after)
      VALUES (${claims.session_id}::uuid, ${data.user.id}::uuid, now() + interval '12 hours')
      ON CONFLICT (id) DO NOTHING`;
    return {
      userId: data.user.id,
      tenantId,
      email,
      accessToken: session.access_token,
      refreshToken: session.refresh_token,
      sessionId: claims.session_id,
      expiresAt: session.expires_at ?? Math.floor(Date.now() / 1000) + 3600,
    };
  }

  private async tenantAndUser(
    workspace: Workspace,
    userId: string,
    email: string
  ): Promise<string> {
    const tenant = await this.prisma.tenant.upsert({
      where: { slug: workspace.slug },
      update: { name: workspace.name, plan: workspace.plan },
      create: {
        name: workspace.name,
        slug: workspace.slug,
        plan: workspace.plan,
        businessType: 'OTHER',
      },
    });
    await this.prisma.user.upsert({
      where: { id: userId },
      update: { email, tenantId: tenant.id, emailVerified: true, role: 'ADMIN' },
      create: { id: userId, email, tenantId: tenant.id, emailVerified: true, role: 'ADMIN' },
    });
    const ws = await this.prisma.workspace.upsert({
      where: { slug: `${workspace.slug}-ws` },
      update: { plan: workspace.plan },
      create: {
        name: `${workspace.name} WS`,
        slug: `${workspace.slug}-ws`,
        plan: workspace.plan,
        industry: 'services',
      },
    });
    await this.prisma.workspaceMember.upsert({
      where: { userId_workspaceId: { userId, workspaceId: ws.id } },
      update: { role: 'owner', isDefault: true },
      create: { userId, workspaceId: ws.id, role: 'owner', isDefault: true },
    });
    return tenant.id as string;
  }

  /** Removes the Supabase users this run made (the run's own database is dropped by the caller). */
  async cleanup(): Promise<void> {
    for (const id of this.createdAuthUsers)
      await this.admin.auth.admin.deleteUser(id).catch(() => undefined);
    await this.prisma.$disconnect();
  }

  /** Reads the run's database directly, for the isolation and disconnect checks. */
  query<T>(sql: string, ...params: unknown[]): Promise<T[]> {
    return this.prisma.$queryRawUnsafe(sql, ...params) as Promise<T[]>;
  }
}

/** A tRPC mutation over HTTP as the user (the API takes plain JSON, no transformer). */
export async function trpcMutation<T>(
  apiUrl: string,
  user: Pick<TestUser, 'accessToken'>,
  procedure: string,
  input: unknown
): Promise<T> {
  const response = await fetch(`${apiUrl}/api/trpc/${procedure}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.accessToken}` },
    body: JSON.stringify(input),
  });
  const body = (await response.json()) as { result?: { data?: T }; error?: { message?: string } };
  if (!response.ok || body.result === undefined) {
    throw new Error(
      `${procedure} failed (${String(response.status)}): ${body.error?.message ?? 'no detail'}`
    );
  }
  return body.result.data as T;
}

export async function trpcQuery<T>(
  apiUrl: string,
  user: Pick<TestUser, 'accessToken'>,
  procedure: string,
  input?: unknown
): Promise<T> {
  const query = input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`;
  const response = await fetch(`${apiUrl}/api/trpc/${procedure}${query}`, {
    headers: { Authorization: `Bearer ${user.accessToken}` },
  });
  const body = (await response.json()) as { result?: { data?: T }; error?: { message?: string } };
  if (!response.ok || body.result === undefined) {
    throw new Error(
      `${procedure} failed (${String(response.status)}): ${body.error?.message ?? 'no detail'}`
    );
  }
  return body.result.data as T;
}
