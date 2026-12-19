-- CreateTable
CREATE TABLE IF NOT EXISTS "WhatsAppTransactionalPermission" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "phoneNumber" TEXT NOT NULL,
    "customerId" TEXT,
    "orderId" TEXT,
    "scope" TEXT NOT NULL DEFAULT 'ORDER_UPDATES',
    "source" TEXT NOT NULL,
    "evidence" TEXT,
    "grantedAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WhatsAppTransactionalPermission_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "WhatsAppTransactionalPermission_shop_phoneNumber_key" ON "WhatsAppTransactionalPermission"("shop", "phoneNumber");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "WhatsAppTransactionalPermission_shop_customerId_idx" ON "WhatsAppTransactionalPermission"("shop", "customerId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "WhatsAppTransactionalPermission_shop_orderId_idx" ON "WhatsAppTransactionalPermission"("shop", "orderId");
