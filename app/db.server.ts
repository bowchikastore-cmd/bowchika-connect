import { AsyncLocalStorage } from "node:async_hooks";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

const clients = new AsyncLocalStorage<{ connectionString?: string; source?: string; client?: PrismaClient }>();

export function getRequestPrisma() {
  const request = clients.getStore();
  if (!request) throw new Error("Prisma requires a Worker request context.");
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
