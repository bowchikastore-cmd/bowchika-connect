-- CreateTable
CREATE TABLE "WhatsAppTransactionalPermission" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "phoneNumber" TEXT NOT NULL,
    "customerId" TEXT,
    "orderId" TEXT,
    "scope" TEXT NOT NULL DEFAULT 'ORDER_UPDATES',
    "source" TEXT NOT NULL,
    "evidence" TEXT,
    "grantedAt" DATETIME NOT NULL,
    "revokedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppTransactionalPermission_shop_phoneNumber_key" ON "WhatsAppTransactionalPermission"("shop", "phoneNumber");

-- CreateIndex
CREATE INDEX "WhatsAppTransactionalPermission_shop_customerId_idx" ON "WhatsAppTransactionalPermission"("shop", "customerId");

-- CreateIndex
CREATE INDEX "WhatsAppTransactionalPermission_shop_orderId_idx" ON "WhatsAppTransactionalPermission"("shop", "orderId");
