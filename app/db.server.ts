import { AsyncLocalStorage } from "node:async_hooks";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

const clients = new AsyncLocalStorage<{ connectionString?: string; source?: string; client?: PrismaClient; memo?: Map<string,Promise<unknown>> }>();

// A long-running Render process shares one bounded pool. Cloudflare requests
// still require their own Hyperdrive context and never use this fallback.
let renderClient: PrismaClient | undefined;
function renderDatabase() {
  const connectionString = process.env.DATABASE_URL;
  if (process.env.RENDER !== "true" || process.env.BOWCHIKA_DEV_SHOP ||
      (process.env.BOWCHIKA_SENDER_ENGINE ?? "render") !== "render" ||
      !connectionString || !/^postgres(ql)?:\/\//.test(connectionString)) {
    throw new Error("Prisma requires a Worker request context.");
  }
  return renderClient ??= new PrismaClient({
    adapter: new PrismaPg({ connectionString, max: 5, connectionTimeoutMillis: 15000 }),
    transactionOptions: {maxWait: 10000, timeout: 60000},
  });
}

// Cache only within a single Worker request. Never share authorization across requests.
export function memoizeRequest<T>(key:string, factory:()=>Promise<T>):Promise<T> {
  const context=clients.getStore();
  if(!context)return factory();
  const memo=context.memo??=new Map();
  const cached=memo.get(key) as Promise<T>|undefined;
  if(cached)return cached;
  const value=factory();
  memo.set(key,value);
  return value;
}

export function getRequestPrisma() {
  const request = clients.getStore();
  if (!request) return renderDatabase();
  if (!request.client) {
    if (!request.connectionString) throw new Error("The Worker Hyperdrive binding is missing.");
    // SQLite is used only by isolated local regression tests. Hosted Hyperdrive
    // always supplies a PostgreSQL connection string.
    request.client = request.connectionString.startsWith("file:")
      ? new PrismaClient()
      : new PrismaClient({ adapter: new PrismaPg({ connectionString: request.connectionString }) });
  }
  return request.client;
}

export function withRequestPrisma<T>(connectionString: string | undefined, callback: () => Promise<T>, source?: string) {
  const request: { connectionString?: string; source?: string; client?: PrismaClient } = { connectionString, source };
  return clients.run(request, async () => {
    try {
      return await callback();
    } finally {
      await request.client?.$disconnect();
    }
  });
}

export default new Proxy({} as PrismaClient, {
  get(_target, property) {
    const client = getRequestPrisma();
    const value = Reflect.get(client, property, client);
    return typeof value === "function" ? value.bind(client) : value;
  },
});

export const ownerFeedConnection = () => clients.getStore()?.source;
