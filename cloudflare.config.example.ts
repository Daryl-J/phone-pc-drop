export default {
  accountId: "YOUR_CLOUDFLARE_ACCOUNT_ID",
  worker: {
    name: "desktop-drop",
    compatibilityDate: "2026-12-13",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "./worker/index.js",
    domains: ["drop.your-domain.com"],
    observability: {
      enabled: true,
      traces: {
        enabled: true,
      },
    },
    assets: {
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "none",
      runWorkerFirst: ["/api/*"],
    },
    env: {
      DROP_DB: {
        type: "d1",
        name: "desktop-drop-db",
        id: "YOUR_D1_DATABASE_ID",
      },
      DROP_KV: {
        type: "kv",
        id: "YOUR_KV_NAMESPACE_ID",
      },
      ASSETS: {
        type: "assets",
      },
    },
  },
};
