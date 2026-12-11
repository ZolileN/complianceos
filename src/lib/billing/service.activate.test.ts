import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';

/**
 * A tiny in-memory stand-in for the tables activateSubscription touches.
 * Writes are queued as descriptors and applied by $transaction all-or-nothing,
 * with a primary-key check on BillingPayment.reference — the same guarantee
 * Postgres gives the real code.
 */
type Sub = {
  tenantId: string;
  plan: string;
  status: string;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  [key: string]: unknown;
};

const db = vi.hoisted(() => ({
  tenants: new Map<string, { id: string; plan: string; limitsOverride: string }>(),
  subs: new Map<string, Record<string, unknown>>(),
  payments: new Map<string, Record<string, unknown>>(),
  failNextTransactionWith: null as unknown,
}));

const { logAdminActionMock } = vi.hoisted(() => ({
  logAdminActionMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/prisma', () => {
  type Op = { apply: () => void; check?: () => void };
  return {
    prisma: {
      tenant: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          db.tenants.get(where.id) ?? null
        ),
        update: vi.fn(({ where, data }: { where: { id: string }; data: { plan: string } }): Op => ({
          apply: () => {
            const t = db.tenants.get(where.id)!;
            db.tenants.set(where.id, { ...t, ...data });
          },
        })),
      },
      subscription: {
        findUnique: vi.fn(async ({ where }: { where: { tenantId: string } }) =>
          db.subs.get(where.tenantId) ?? null
        ),
        upsert: vi.fn(
          ({
            where,
            create,
            update,
          }: {
            where: { tenantId: string };
            create: Record<string, unknown>;
            update: Record<string, unknown>;
          }): Op => ({
            apply: () => {
              const existing = db.subs.get(where.tenantId);
              db.subs.set(where.tenantId, existing ? { ...existing, ...update } : { ...create });
            },
          })
        ),
      },
      billingPayment: {
        findUnique: vi.fn(async ({ where }: { where: { reference: string } }) =>
          db.payments.get(where.reference) ?? null
        ),
        create: vi.fn(({ data }: { data: { reference: string } }): Op => ({
          check: () => {
            if (db.payments.has(data.reference)) {
              throw new Prisma.PrismaClientKnownRequestError(
                'Unique constraint failed on the fields: (`reference`)',
                { code: 'P2002', clientVersion: 'test' }
              );
            }
          },
          apply: () => {
            db.payments.set(data.reference, { ...data });
          },
        })),
      },
      $transaction: vi.fn(async (ops: Op[]) => {
        if (db.failNextTransactionWith) {
          const err = db.failNextTransactionWith;
          db.failNextTransactionWith = null;
          throw err;
        }
        ops.forEach((op) => op.check?.());
        ops.forEach((op) => op.apply());
      }),
    },
  };
});

vi.mock('@/lib/admin-audit', () => ({ logAdminAction: logAdminActionMock }));

vi.mock('@/lib/billing/provider', () => ({
  getBillingProvider: () => ({ id: 'paystack' }),
}));

import { activateSubscription } from '@/lib/billing/service';

const TENANT = 'tenant_1';
const DAY = 24 * 60 * 60 * 1000;

function sub(): Sub {
  return db.subs.get(TENANT) as Sub;
}

describe('activateSubscription with a payment reference', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T10:00:00Z'));
    db.tenants.clear();
    db.subs.clear();
    db.payments.clear();
    db.failNextTransactionWith = null;
    logAdminActionMock.mockClear();

    db.tenants.set(TENANT, { id: TENANT, plan: 'starter', limitsOverride: '{}' });
    db.subs.set(TENANT, {
      tenantId: TENANT,
      plan: 'starter',
      status: 'trialing',
      currentPeriodStart: null,
      currentPeriodEnd: null,
    });
  });

  it('extends the paid period once when Paystack confirms the same payment twice', async () => {
    // Browser callback, then the webhook for the same charge.
    await activateSubscription(TENANT, { plan: 'growth', paymentReference: 'PX-1' });
    const afterCallback = sub().currentPeriodEnd;

    vi.setSystemTime(new Date('2026-12-11T10:00:05Z'));
    await activateSubscription(TENANT, { plan: 'growth', paymentReference: 'PX-1' });

    expect(afterCallback).toEqual(new Date('2027-01-11T10:00:00Z'));
    expect(sub().currentPeriodEnd).toEqual(afterCallback);
    expect(sub().status).toBe('active');
    expect(db.payments.size).toBe(1);
    expect(logAdminActionMock).toHaveBeenCalledTimes(1);
  });

  it('ignores any number of webhook retries for one payment', async () => {
    for (let i = 0; i < 4; i += 1) {
      await activateSubscription(TENANT, { plan: 'growth', paymentReference: 'PX-1' });
    }
    expect(sub().currentPeriodEnd).toEqual(new Date('2027-01-11T10:00:00Z'));
  });

  it('still adds a month for each distinct payment (early renewal)', async () => {
    await activateSubscription(TENANT, { plan: 'growth', paymentReference: 'PX-1' });

    // Renewal paid 25 days later, before the first period ends.
    vi.setSystemTime(new Date(Date.parse('2026-12-11T10:00:00Z') + 25 * DAY));
    await activateSubscription(TENANT, { plan: 'growth', paymentReference: 'PXRN-2' });

    expect(sub().currentPeriodEnd).toEqual(new Date('2027-02-11T10:00:00Z'));
    expect(db.payments.size).toBe(2);
  });

  it('records the payment against the tenant, plan and provider', async () => {
    await activateSubscription(TENANT, { plan: 'professional', paymentReference: 'PX-9' });
    expect(db.payments.get('PX-9')).toEqual({
      reference: 'PX-9',
      tenantId: TENANT,
      plan: 'professional',
      provider: 'paystack',
    });
  });

  it('re-raises a unique-key failure that is not a repeated payment', async () => {
    db.failNextTransactionWith = new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed on the fields: (`tenantId`)',
      { code: 'P2002', clientVersion: 'test' }
    );
    await expect(
      activateSubscription(TENANT, { plan: 'growth', paymentReference: 'PX-NEW' })
    ).rejects.toThrow(/Unique constraint/);
    expect(sub().status).toBe('trialing');
  });

  it('keeps the old behaviour for activations without a payment (admin / manual)', async () => {
    await activateSubscription(TENANT, { plan: 'growth' });
    await activateSubscription(TENANT, { plan: 'growth' });
    expect(db.payments.size).toBe(0);
    expect(sub().currentPeriodEnd).toEqual(new Date('2027-02-11T10:00:00Z'));
  });
});
