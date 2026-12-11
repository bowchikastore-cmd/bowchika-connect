import { createRequestHandler, type ServerBuild } from "react-router";
import type { withRequestPrisma } from "../app/db.server";
import * as build from "../build/server/index.js";

const serverBuild = build as unknown as ServerBuild;
const handleRequest = createRequestHandler(serverBuild);
const runtime = serverBuild.entry.module as ServerBuild["entry"]["module"] & {
  withRequestPrisma: typeof withRequestPrisma;
};

type Bindings = { HYPERDRIVE?: { connectionString: string } };

export default {
  fetch(request: Request, env: Bindings) {
    return runtime.withRequestPrisma(env.HYPERDRIVE?.connectionString, () => handleRequest(request));
  },
};
