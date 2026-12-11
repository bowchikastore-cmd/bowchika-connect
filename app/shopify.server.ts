import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import type { PrismaClient } from "@prisma/client";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import { getRequestPrisma } from "./db.server";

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

const workerSessionStorage = {
  storeSession: (session: ShopifySession) => getRequestSessionStorage().storeSession(session),
  loadSession: (id: string) => getRequestSessionStorage().loadSession(id),
  deleteSession: (id: string) => getRequestSessionStorage().deleteSession(id),
  deleteSessions: (ids: string[]) => getRequestSessionStorage().deleteSessions(ids),
  findSessionsByShop: (shop: string) => getRequestSessionStorage().findSessionsByShop(shop),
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
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;
