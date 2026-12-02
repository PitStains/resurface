import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

// VITE_TARGET=static switches the web build to the read-only static mirror data
// layer (staticApi.ts) instead of the live server API, and hides every write
// affordance. See docs/static-mirror-plan.md. The flag is baked in at build time
// as the constant `__STATIC_MODE__` so there is no runtime env lookup.
const isStatic = process.env.VITE_TARGET === "static";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: { __STATIC_MODE__: JSON.stringify(isStatic) },
  server: {
    proxy: { "/api": "http://127.0.0.1:7433" },
  },
});
