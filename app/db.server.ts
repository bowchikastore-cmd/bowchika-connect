import { AsyncLocalStorage } from "node:async_hooks";
import { PrismaClient } from "@prisma/client";
import { PrismaNeon } from "@prisma/adapter-neon";

const clients = new AsyncLocalStorage<{ client?: PrismaClient }>();

export function getRequestPrisma() {
  const request = clients.getStore();
  if (!request) throw new Error("Prisma requires a Worker request context.");
  if (!request.client) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("Worker database configuration is missing.");
    request.client = new PrismaClient({ adapter: new PrismaNeon({ connectionString }) });
  }
  return request.client;
}

export function withRequestPrisma<T>(callback: () => Promise<T>) {
  const request: { client?: PrismaClient } = {};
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
