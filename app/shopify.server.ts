import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import type { PrismaClient } from "@prisma/client";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import { getRequestPrisma, memoizeRequest } from "./db.server";
import { assertDevAdminRequest, assertDevShop, permitsDevShop } from "./dev-shop-guard";

type Storage = PrismaSessionStorage<PrismaClient>;
type ShopifySession = Parameters<Storage["storeSession"]>[0];
const requestStorage = new WeakMap<PrismaClient, Storage>();

function getRequestSessionStorage() {
  const client = getRequestPrisma();
  let storage = requestStorage.get(client);
  if (!storage) {
    storage = new PrismaSessionStorage(client, { connectionRetries: 1, connectionRetryIntervalMs: 0 });
    requestStorage.set(client, storage);
  }
  return storage;
}

const devShop = () => process.env.BOWCHIKA_DEV_SHOP || process.env.BOWCHIKA_PROD_SHOP;
async function deleteAllowedSession(id: string) {
  const storage = getRequestSessionStorage();
  if (devShop()) {
    const session = await storage.loadSession(id);
    if (!session || !permitsDevShop(session.shop, devShop())) return true;
  }
  return storage.deleteSession(id);
}
const workerSessionStorage = {
  storeSession: async (session: ShopifySession) => {
    if (!permitsDevShop(session.shop, devShop())) return false;
    return getRequestSessionStorage().storeSession(session);
  },
  loadSession: async (id: string) => {
    const session = await getRequestSessionStorage().loadSession(id);
    return session && permitsDevShop(session.shop, devShop()) ? session : undefined;
  },
  deleteSession: deleteAllowedSession,
  deleteSessions: async (ids: string[]) => {
    if (!devShop()) return getRequestSessionStorage().deleteSessions(ids);
    return (await Promise.all(ids.map(deleteAllowedSession))).every(Boolean);
  },
  findSessionsByShop: async (shop: string) => {
    if (!permitsDevShop(shop, devShop())) return [];
    return getRequestSessionStorage().findSessionsByShop(shop);
  },
};

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.July26,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: workerSessionStorage,
  distribution: AppDistribution.AppStore,
  future: {
    expiringOfflineAccessTokens: true,
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;
export const apiVersion = ApiVersion.July26;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = {
  ...shopify.authenticate,
  admin: async (request: Request) => {
    assertDevAdminRequest(request,devShop());
    const context = await memoizeRequest("shopify-admin:"+request.method+":"+request.url,()=>shopify.authenticate.admin(request));
    assertDevShop(context.session.shop,devShop());
    return context;
  },
  webhook: async (request: Request) => {
    if (devShop()) assertDevShop(request.headers.get("X-Shopify-Shop-Domain"),devShop());
    const context = await shopify.authenticate.webhook(request);
    assertDevShop(context.shop,devShop());
    return context;
  },
};
export const unauthenticated = {
  ...shopify.unauthenticated,
  admin: async (shop: string) => {
    assertDevShop(shop,devShop());
    return shopify.unauthenticated.admin(shop);
  },
};
export const login = async (request: Request) => {
  if (devShop()) {
    assertDevAdminRequest(request,devShop());
    if (request.method === "POST") assertDevShop((await request.clone().formData()).get("shop"),devShop());
  }
  return shopify.login(request);
};
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;
