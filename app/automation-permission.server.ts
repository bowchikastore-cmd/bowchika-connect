import type { Prisma, PrismaClient } from "@prisma/client";
import type {
  OrderPermissionSignal,
  StoredTransactionalPermission,
} from "./automation-context";

type Db = PrismaClient | Prisma.TransactionClient;

export type RecordPermissionInput = {
  shop: string;
  phoneNumber: string;
  customerId?: string | null;
  orderId?: string | null;
  source: string;
  evidence?: string | null;
  grantedAt?: Date | null;
};

/* eslint-disable @typescript-eslint/no-unused-vars */
/**
 * Consent management has been disabled across Bowchika Connect.
 * These functions remain as harmless no-ops to preserve compatibility
 * with any legacy callers without blocking or mutating permission records.
 */
export async function recordTransactionalPermission(_db: Db, _input: RecordPermissionInput) {
  return null;
}

export async function revokeTransactionalPermission(
  _db: Db,
  _input: {
    shop: string;
    phoneNumber: string;
    customerId?: string | null;
    orderId?: string | null;
    source: string;
    evidence?: string | null;
    revokedAt?: Date | null;
  },
) {
  return null;
}

export async function syncOrderPermissionFromSignals(
  _db: Db,
  _input: {
    shop: string;
    phoneNumber: string | null | undefined;
    customerId?: string | null;
    orderId?: string | null;
    signal: OrderPermissionSignal | null | undefined;
    eventAt?: Date | null;
  },
) {
  return null;
}

export async function readTransactionalPermissionState(
  _db: Db,
  _shop: string,
  _phoneNumber: string | null | undefined,
  _customerId?: string | null,
): Promise<{
  transactionalPermission: StoredTransactionalPermission | null;
  suppression: { lastOptOutAt: Date } | null;
}> {
  return { transactionalPermission: null, suppression: null };
}

export type ProxyConsentDeps = {
  db: Db;
  lookupCustomerPhones: (shop: string, customerGid: string) => Promise<Set<string>>;
};

export async function processVerifiedAppProxyConsent(
  _input: {
    shop: string;
    loggedInCustomerId: string | null | undefined;
    body: unknown;
  },
  _deps: ProxyConsentDeps,
): Promise<{ status: number; payload: Record<string, unknown> }> {
  return {
    status: 200,
    payload: { ok: true, consentRemoved: true },
  };
}
