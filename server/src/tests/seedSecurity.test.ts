import { describe, it, expect, vi } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import bcrypt from 'bcryptjs';
import { Role } from '@prisma/client';
import {
  main as runSeed,
  assertSafeSeedEnvironment,
  resolveSeedDemoPassword,
} from '../../prisma/seed.js';

const execFileAsync = promisify(execFile);

function createMockSeedPrisma(options?: {
  existingUsers?: Record<string, any>;
}) {
  const existingUsers = options?.existingUsers ?? {};
  const createdUsers: any[] = [];

  const mock = {
    user: {
      findUnique: vi.fn(async ({ where }: any) => existingUsers[where.email] ?? null),
      create: vi.fn(async ({ data }: any) => {
        const record = { id: `mock-${createdUsers.length + 1}`, ...data };
        createdUsers.push(record);
        return record;
      }),
      update: vi.fn(async () => {
        throw new Error('user.update must not be called by seed');
      }),
      upsert: vi.fn(async () => {
        throw new Error('user.upsert must not be called by seed');
      }),
      updateMany: vi.fn(async () => {
        throw new Error('user.updateMany must not be called by seed');
      }),
    },
    organizerProfile: {
      upsert: vi.fn(async ({ create }: any) => ({ id: 'org-prof-1', ...create })),
    },
    event: {
      findUnique: vi.fn(async () => null),
      findUniqueOrThrow: vi.fn(),
      create: vi.fn(async ({ data }: any) => ({
        id: `evt-${data.slug}`,
        slug: data.slug,
        title: data.title,
        ticketTiers: (data.ticketTiers?.create ?? []).map((t: any, idx: number) => ({
          id: `tier-${idx}-${data.slug}`,
          ...t,
        })),
      })),
    },
    ticketTier: {
      create: vi.fn(),
    },
    order: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async ({ data }: any) => ({ id: 'ord-1', ...data })),
    },
  };

  return { mock, createdUsers };
}

describe('SEC-Seed: Seed Script Production Guard & Credential Hygiene', () => {
  it('aborts unconditionally when NODE_ENV=production before touching the database', async () => {
    const { mock } = createMockSeedPrisma();

    await expect(
      runSeed({
        prismaClient: mock as any,
        env: {
          NODE_ENV: 'production',
          SEED_DEMO_PASSWORD: 'LocalDevOnlyPassword123!',
          SEED_ALLOW_REMOTE_DB: 'true',
          DATABASE_URL: 'postgresql://user:pass@localhost:5432/outside_vip',
        },
      })
    ).rejects.toThrow(/NODE_ENV=production/i);

    await expect(
      runSeed({
        prismaClient: mock as any,
        env: {
          NODE_ENV: ' PRODUCTION ',
          SEED_DEMO_PASSWORD: 'LocalDevOnlyPassword123!',
          DATABASE_URL: 'postgresql://user:pass@localhost:5432/outside_vip',
        },
      })
    ).rejects.toThrow(/NODE_ENV=production/i);

    expect(mock.user.findUnique).not.toHaveBeenCalled();
    expect(mock.user.create).not.toHaveBeenCalled();
    expect(mock.user.updateMany).not.toHaveBeenCalled();
    expect(mock.event.create).not.toHaveBeenCalled();
    expect(mock.order.create).not.toHaveBeenCalled();
  });

  it('aborts in production hosting environments (RENDER, VERCEL_ENV, RAILWAY_ENVIRONMENT, APP_ENV)', () => {
    expect(() => assertSafeSeedEnvironment({ NODE_ENV: 'development', RENDER: 'true' })).toThrow(
      /production hosting environment/i
    );
    expect(() =>
      assertSafeSeedEnvironment({ NODE_ENV: 'development', VERCEL_ENV: 'production' })
    ).toThrow(/production hosting environment/i);
    expect(() =>
      assertSafeSeedEnvironment({ NODE_ENV: 'development', RAILWAY_ENVIRONMENT: 'production' })
    ).toThrow(/production hosting environment/i);
    expect(() =>
      assertSafeSeedEnvironment({ NODE_ENV: 'development', APP_ENV: 'production' })
    ).toThrow(/production hosting environment/i);
  });

  it('refuses remote database hosts unless explicitly permitted in non-production', async () => {
    const { mock } = createMockSeedPrisma();

    await expect(
      runSeed({
        prismaClient: mock as any,
        env: {
          NODE_ENV: 'development',
          SEED_DEMO_PASSWORD: 'LocalDevOnlyPassword123!',
          DATABASE_URL: 'postgresql://user:pass@ep-cool-pooler.us-east-1.aws.neon.tech/neondb',
        },
      })
    ).rejects.toThrow(/non-local database host/i);

    expect(mock.user.findUnique).not.toHaveBeenCalled();
    expect(mock.user.create).not.toHaveBeenCalled();
  });

  it('refuses to run when SEED_DEMO_PASSWORD is missing or blank before any database writes', async () => {
    const { mock } = createMockSeedPrisma();

    expect(() => resolveSeedDemoPassword({})).toThrow(/SEED_DEMO_PASSWORD/i);
    expect(() => resolveSeedDemoPassword({ SEED_DEMO_PASSWORD: '   ' })).toThrow(
      /SEED_DEMO_PASSWORD/i
    );

    await expect(
      runSeed({
        prismaClient: mock as any,
        env: {
          NODE_ENV: 'development',
          DATABASE_URL: 'postgresql://user:pass@localhost:5432/outside_vip',
        },
      })
    ).rejects.toThrow(/SEED_DEMO_PASSWORD/i);

    expect(mock.user.findUnique).not.toHaveBeenCalled();
    expect(mock.user.create).not.toHaveBeenCalled();
    expect(mock.user.updateMany).not.toHaveBeenCalled();
  });

  it('preserves existing accounts without overwriting passwordHash/role and never runs global updateMany', async () => {
    const existingAdmin = {
      id: 'existing-admin-id',
      email: 'admin@outside.vip',
      name: 'Real Operator Admin',
      passwordHash: '$2b$10$existingRealHash',
      role: Role.ADMIN,
      emailVerified: true,
    };
    const existingOrganizer = {
      id: 'existing-org-id',
      email: 'sol@outside.vip',
      name: 'Existing Org',
      passwordHash: '$2b$10$existingOrgHash',
      role: Role.ORGANIZER,
      emailVerified: true,
    };
    const existingAttendee = {
      id: 'existing-att-id',
      email: 'alex@outside.vip',
      name: 'Existing Attendee',
      passwordHash: '$2b$10$existingAttHash',
      role: Role.ATTENDEE,
      emailVerified: false,
    };

    const { mock } = createMockSeedPrisma({
      existingUsers: {
        'admin@outside.vip': existingAdmin,
        'sol@outside.vip': existingOrganizer,
        'alex@outside.vip': existingAttendee,
      },
    });

    await runSeed({
      prismaClient: mock as any,
      env: {
        NODE_ENV: 'development',
        SEED_DEMO_PASSWORD: 'CustomDevSeedPassword99!',
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/outside_vip',
      },
    });

    expect(mock.user.create).not.toHaveBeenCalled();
    expect(mock.user.update).not.toHaveBeenCalled();
    expect(mock.user.upsert).not.toHaveBeenCalled();
    expect(mock.user.updateMany).not.toHaveBeenCalled();
  });

  it('refuses to overwrite or escalate an existing user whose role differs from expected seed role', async () => {
    const { mock } = createMockSeedPrisma({
      existingUsers: {
        'admin@outside.vip': {
          id: 'conflict-id',
          email: 'admin@outside.vip',
          role: Role.ATTENDEE,
        },
      },
    });

    await expect(
      runSeed({
        prismaClient: mock as any,
        env: {
          NODE_ENV: 'development',
          SEED_DEMO_PASSWORD: 'CustomDevSeedPassword99!',
          DATABASE_URL: 'postgresql://user:pass@localhost:5432/outside_vip',
        },
      })
    ).rejects.toThrow(/Refusing to seed admin@outside\.vip/i);

    expect(mock.user.create).not.toHaveBeenCalled();
    expect(mock.user.update).not.toHaveBeenCalled();
  });

  it('creates development demo users using SEED_DEMO_PASSWORD hash in local development when DB is fresh', async () => {
    const { mock, createdUsers } = createMockSeedPrisma();
    const customPassword = 'FreshLocalSeedPass!42';

    await runSeed({
      prismaClient: mock as any,
      env: {
        NODE_ENV: 'development',
        SEED_DEMO_PASSWORD: customPassword,
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/outside_vip',
      },
    });

    expect(createdUsers).toHaveLength(3);
    expect(createdUsers.map((u) => u.email)).toEqual([
      'admin@outside.vip',
      'sol@outside.vip',
      'alex@outside.vip',
    ]);
    for (const user of createdUsers) {
      expect(await bcrypt.compare(customPassword, user.passwordHash)).toBe(true);
    }
    expect(mock.user.updateMany).not.toHaveBeenCalled();
    expect(mock.event.create).toHaveBeenCalledTimes(6);
    expect(mock.order.create).toHaveBeenCalledTimes(1);
  });

  it('CLI entrypoint aborts immediately with non-zero exit when NODE_ENV=production', async () => {
    const seedPath = path.resolve(process.cwd(), 'server/prisma/seed.ts');
    const tsxBin = path.resolve(process.cwd(), 'node_modules/.bin/tsx');

    await expect(
      execFileAsync(tsxBin, [seedPath], {
        env: {
          ...process.env,
          NODE_ENV: 'production',
          SEED_DEMO_PASSWORD: 'ShouldStillFailInProd123!',
        },
      })
    ).rejects.toMatchObject({
      code: 1,
    });
  });
});
