import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  publicDir: "build/client",
  plugins: [cloudflare()],
  resolve: {
    alias: [{
      find: /^@prisma\/client$/,
      replacement: fileURLToPath(new URL("./node_modules/.prisma/client/wasm.js", import.meta.url)),
    }],
  },
});
