import type { Inbox } from "./inbox";
import { DrizzleQueryError } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

export interface Env {
  DB: D1Database;
  INBOX: DurableObjectNamespace<Inbox>;
  SELF_HOSTED?: string;
  ASSETS?: Fetcher;
  RELAY_LIMIT?: RateLimit;
  SETUP_CODE?: string;
  OWNER_EMAIL?: string;
  BETTER_AUTH_URL: string;
  BETTER_AUTH_SECRET: string;
  REVIEW_CODE_HASHES?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  APPLE_CLIENT_ID?: string;
  APPLE_CLIENT_SECRET?: string;
  APPLE_TEAM_ID?: string;
  APPLE_KEY_ID?: string;
  APPLE_PRIVATE_KEY?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  FCM_PROJECT_ID: string;
  FCM_CLIENT_EMAIL: string;
  FCM_PRIVATE_KEY: string;
  APNS_TEAM_ID?: string;
  APNS_KEY_ID?: string;
  APNS_PRIVATE_KEY?: string;
  APNS_ENVIRONMENT?: string;
}

export const database = (env: Env) => drizzle(env.DB);

// Drizzle messages contain query parameters, so only D1's own message is safe to log.
export function reason(error: unknown) {
  const cause = error instanceof DrizzleQueryError ? error.cause : error;
  if (!(cause instanceof Error)) return "Unknown error";
  return cause.message.startsWith("D1_ERROR") ? cause.message : cause.name;
}
