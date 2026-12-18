import type { Prisma, PrismaClient } from "@prisma/client";
import {
  normalizeOrderPhoneCandidate,
  type OrderPermissionSignal,
  type StoredTransactionalPermission,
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

export async function recordTransactionalPermission(db: Db, input: RecordPermissionInput) {
  const phoneNumber = normalizeOrderPhoneCandidate(input.phoneNumber, "India", "INR");
  if (!phoneNumber) return null;
  const grantedAt = input.grantedAt ?? new Date();

  const [existing, suppression] = await Promise.all([
    db.whatsAppTransactionalPermission.findUnique({
      where: { shop_phoneNumber: { shop: input.shop, phoneNumber } },
    }),
    db.whatsAppContactSuppression.findUnique({
      where: { shop_phoneNumber: { shop: input.shop, phoneNumber } },
      select: { lastOptOutAt: true },
    }),
  ]);

  // Never override a more recent opt-out or revocation with an older grant event.
  if (suppression && suppression.lastOptOutAt.getTime() >= grantedAt.getTime()) {
    return existing;
  }
  if (existing?.revokedAt && existing.revokedAt.getTime() >= grantedAt.getTime()) {
    return existing;
  }
  if (existing && !existing.revokedAt && existing.grantedAt.getTime() >= grantedAt.getTime()) {
    if ((input.orderId && !existing.orderId) || (input.customerId && !existing.customerId)) {
      return db.whatsAppTransactionalPermission.update({
        where: { shop_phoneNumber: { shop: input.shop, phoneNumber } },
        data: {
          orderId: existing.orderId ?? input.orderId ?? null,
          customerId: existing.customerId ?? input.customerId ?? null,
        },
      });
    }
    return existing;
  }

  return db.whatsAppTransactionalPermission.upsert({
    where: { shop_phoneNumber: { shop: input.shop, phoneNumber } },
    create: {
      shop: input.shop,
      phoneNumber,
      customerId: input.customerId ?? null,
      orderId: input.orderId ?? null,
      source: input.source,
      evidence: input.evidence?.slice(0, 120) ?? null,
      grantedAt,
      revokedAt: null,
    },
    update: {
      customerId: input.customerId ?? existing?.customerId ?? null,
      orderId: input.orderId ?? existing?.orderId ?? null,
      source: input.source,
      evidence: input.evidence?.slice(0, 120) ?? existing?.evidence ?? null,
      grantedAt,
      revokedAt: null,
    },
  });
}

export async function revokeTransactionalPermission(
  db: Db,
  input: {
    shop: string;
    phoneNumber: string;
    customerId?: string | null;
    orderId?: string | null;
    source: string;
    evidence?: string | null;
    revokedAt?: Date | null;
  },
) {
  const phoneNumber = normalizeOrderPhoneCandidate(input.phoneNumber, "India", "INR");
  if (!phoneNumber) return null;
  const revokedAt = input.revokedAt ?? new Date();
  const existing = await db.whatsAppTransactionalPermission.findUnique({
    where: { shop_phoneNumber: { shop: input.shop, phoneNumber } },
  });

  if (existing && existing.grantedAt.getTime() > revokedAt.getTime()) {
    return existing;
  }
  if (existing?.revokedAt && existing.revokedAt.getTime() >= revokedAt.getTime()) {
    return existing;
  }

  return db.whatsAppTransactionalPermission.upsert({
    where: { shop_phoneNumber: { shop: input.shop, phoneNumber } },
    create: {
      shop: input.shop,
      phoneNumber,
      customerId: input.customerId ?? null,
      orderId: input.orderId ?? null,
      source: input.source,
      evidence: input.evidence?.slice(0, 120) ?? null,
      grantedAt: revokedAt,
      revokedAt,
    },
    update: {
      revokedAt,
      source: input.source,
      evidence: input.evidence?.slice(0, 120) ?? existing?.evidence ?? null,
    },
  });
}

export async function syncOrderPermissionFromSignals(
  db: Db,
  input: {
    shop: string;
    phoneNumber: string | null | undefined;
    customerId?: string | null;
    orderId?: string | null;
    signal: OrderPermissionSignal | null | undefined;
    eventAt?: Date | null;
  },
) {
  if (!input.phoneNumber || !input.signal || input.signal.status === "NONE") return null;
  const at = input.signal.at ?? input.eventAt ?? new Date();
  if (input.signal.status === "DENIED" || input.signal.status === "UNSUBSCRIBED") {
    return revokeTransactionalPermission(db, {
      shop: input.shop,
      phoneNumber: input.phoneNumber,
      customerId: input.customerId,
      orderId: input.orderId,
      source: input.signal.source ?? "ORDER_DENIED",
      evidence: input.signal.evidence,
      revokedAt: at,
    });
  }
  return recordTransactionalPermission(db, {
    shop: input.shop,
    phoneNumber: input.phoneNumber,
    customerId: input.customerId,
    orderId: input.orderId,
    source: input.signal.source ?? "ORDER_PERMISSION",
    evidence: input.signal.evidence,
    grantedAt: at,
  });
}

export async function readTransactionalPermissionState(
  db: Db,
  shop: string,
  phoneNumber: string | null | undefined,
): Promise<{
  transactionalPermission: StoredTransactionalPermission | null;
  suppression: { lastOptOutAt: Date } | null;
}> {
  const normalized = normalizeOrderPhoneCandidate(phoneNumber, "India", "INR");
  if (!normalized) return { transactionalPermission: null, suppression: null };
  const [perm, suppression] = await Promise.all([
    db.whatsAppTransactionalPermission.findUnique({
      where: { shop_phoneNumber: { shop, phoneNumber: normalized } },
      select: { grantedAt: true, revokedAt: true, source: true, evidence: true },
    }),
    db.whatsAppContactSuppression.findUnique({
      where: { shop_phoneNumber: { shop, phoneNumber: normalized } },
      select: { lastOptOutAt: true },
    }),
  ]);
  return {
    transactionalPermission: perm,
    suppression,
  };
}
