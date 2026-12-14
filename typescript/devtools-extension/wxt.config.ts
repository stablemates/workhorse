import { defineConfig } from "wxt";

export default defineConfig({
  outDir: "dist",
  imports: false,
  manifest: {
    name: "Workhorse DevTools",
    description: "Inspect task metadata from an approved local Workhorse server.",
    optional_host_permissions: ["https://127.0.0.1/*"],
    content_security_policy: {
      extension_pages: "default-src 'self'; connect-src https://127.0.0.1:*; object-src 'none'",
    },
  },
});
