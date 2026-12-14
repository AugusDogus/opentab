import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Config, Effect } from "effect";

export default Alchemy.Stack(
  "OpenTab",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const db = yield* Cloudflare.D1.Database("OpenTabDB", {
      migrations: "../../packages/db/migrations",
    });
    const worker = yield* Cloudflare.Worker("OpenTab", {
      ...(stage === "staging" ? { name: "opentab-staging", workersDev: true } : {}),
      main: "../server/src/worker.ts",
      assets: "../server/dist",
      compatibility: { date: "2026-10-01", flags: ["nodejs_compat"] },
      env: {
        DB: db,
        INBOX: Cloudflare.DurableObject("INBOX", { className: "Inbox", storage: "sqlite" }),
        BETTER_AUTH_URL: yield* Config.String("BETTER_AUTH_URL"),
        BETTER_AUTH_SECRET: yield* Config.Redacted("BETTER_AUTH_SECRET"),
        GITHUB_CLIENT_ID: yield* Config.String("GITHUB_CLIENT_ID"),
        GITHUB_CLIENT_SECRET: yield* Config.Redacted("GITHUB_CLIENT_SECRET"),
        GOOGLE_CLIENT_ID: yield* Config.String("GOOGLE_CLIENT_ID"),
        GOOGLE_CLIENT_SECRET: yield* Config.Redacted("GOOGLE_CLIENT_SECRET"),
        APPLE_CLIENT_ID: yield* Config.String("APPLE_CLIENT_ID"),
        APPLE_CLIENT_SECRET: yield* Config.Redacted("APPLE_CLIENT_SECRET"),
        FCM_PROJECT_ID: yield* Config.String("FCM_PROJECT_ID"),
        FCM_CLIENT_EMAIL: yield* Config.String("FCM_CLIENT_EMAIL"),
        FCM_PRIVATE_KEY: yield* Config.Redacted("FCM_PRIVATE_KEY"),
        APNS_KEY_ID: yield* Config.String("APNS_KEY_ID"),
        APNS_TEAM_ID: yield* Config.String("APNS_TEAM_ID"),
        APNS_PRIVATE_KEY: yield* Config.Redacted("APNS_PRIVATE_KEY"),
        APNS_ENVIRONMENT: yield* Config.String("APNS_ENVIRONMENT"),
      },
    });
    return { url: worker.url };
  }),
);
