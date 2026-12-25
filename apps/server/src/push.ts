import { SignJWT, importPKCS8 } from "jose";
import { Effect, Schema } from "effect";
import { Unavailable, type Send } from "@opentab/core/api";
import { device } from "@opentab/db";
import { eq } from "drizzle-orm";
import { database, type Env } from "./env";

const Access = Schema.Struct({
  access_token: Schema.NonEmptyString,
  expires_in: Schema.optional(Schema.Number),
});
const GoogleError = Schema.Struct({
  error: Schema.Struct({
    status: Schema.optional(Schema.String),
    details: Schema.optional(
      Schema.Array(Schema.Struct({ errorCode: Schema.optional(Schema.String) })),
    ),
  }),
});
const AppleError = Schema.Struct({ reason: Schema.String });
const google = "https://oauth2.googleapis.com/token";
type Preview = { sealed: string };
export type PushResult =
  | { status: "sent" }
  | { status: "unregistered" }
  | { status: "failed"; code: number | null; reason: string };
const failed = (code: number | null, reason: string): PushResult => ({
  status: "failed",
  code,
  reason,
});

// Cache the token, not its promise. A Worker request cannot await I/O started by another.
let access: { email: string; token: string; refreshAt: number } | undefined;
async function googleAuthorization(env: Env, signal: AbortSignal) {
  const now = Date.now();
  if (access && access.email === env.FCM_CLIENT_EMAIL && access.refreshAt > now)
    return access.token;
  const key = await importPKCS8(env.FCM_PRIVATE_KEY.replaceAll("\\n", "\n"), "RS256");
  const assertion = await new SignJWT({
    scope: "https://www.googleapis.com/auth/firebase.messaging",
  })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(env.FCM_CLIENT_EMAIL)
    .setAudience(google)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(key);
  const response = await fetch(google, {
    method: "POST",
    signal,
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  if (!response.ok) return failed(response.status, "Google token exchange rejected");
  const body: unknown = await response.json();
  if (!Schema.is(Access)(body)) return failed(response.status, "Invalid Google token response");
  const refreshAt = now + ((body.expires_in ?? 600) - 300) * 1000;
  access = { email: env.FCM_CLIENT_EMAIL, token: body.access_token, refreshAt };
  return body.access_token;
}

const sendAndroid = async (env: Env, token: string, tab: Send | Preview): Promise<PushResult> => {
  const signal = AbortSignal.timeout(10000);
  const authorization = await googleAuthorization(env, signal);
  if (typeof authorization !== "string") return authorization;
  const result = await fetch(
    `https://fcm.googleapis.com/v1/projects/${env.FCM_PROJECT_ID}/messages:send`,
    {
      method: "POST",
      signal,
      headers: {
        Authorization: "Bearer " + authorization,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message: {
          token,
          data:
            "sealed" in tab
              ? { sealed: tab.sealed }
              : { url: tab.url, title: tab.title ?? tab.url },
          android: { priority: "high" },
        },
      }),
    },
  );
  if (result.ok) return { status: "sent" };
  if (result.status === 401 && access?.token === authorization) access = undefined;
  const body: unknown = await result.json().catch(() => null);
  if (!Schema.is(GoogleError)(body)) return failed(result.status, "Unknown FCM error");
  const code = body.error.details?.find((detail) => detail.errorCode)?.errorCode;
  // A bare 404 can also mean a wrong project, so it must not clear valid tokens.
  if (result.status === 404 && code === "UNREGISTERED") return { status: "unregistered" };
  return failed(result.status, code ?? body.error.status ?? "Unknown FCM error");
};

// APNs limits how frequently a provider may replace its JWT. Reuse it within the isolate.
let provider: { keyId: string; team: string; jwt: string; refreshAt: number } | undefined;
export function appleConfigured(
  env: Env,
): env is Env &
  Required<Pick<Env, "APNS_PRIVATE_KEY" | "APNS_TEAM_ID" | "APNS_KEY_ID" | "APNS_ENVIRONMENT">> {
  return !!(
    env.APNS_KEY_ID &&
    env.APNS_TEAM_ID &&
    env.APNS_PRIVATE_KEY &&
    (env.APNS_ENVIRONMENT === "production" || env.APNS_ENVIRONMENT === "development")
  );
}

async function appleAuthorization(env: Env) {
  if (!appleConfigured(env)) return null;
  const now = Date.now();
  if (
    provider &&
    provider.keyId === env.APNS_KEY_ID &&
    provider.team === env.APNS_TEAM_ID &&
    provider.refreshAt > now
  )
    return provider.jwt;
  const key = await importPKCS8(env.APNS_PRIVATE_KEY.replaceAll("\\n", "\n"), "ES256");
  const jwt = await new SignJWT()
    .setProtectedHeader({ alg: "ES256", kid: env.APNS_KEY_ID })
    .setIssuer(env.APNS_TEAM_ID)
    .setIssuedAt()
    .sign(key);
  provider = { keyId: env.APNS_KEY_ID, team: env.APNS_TEAM_ID, jwt, refreshAt: now + 45 * 60_000 };
  return jwt;
}

const sendApple = async (env: Env, token: string, tab: Send | Preview): Promise<PushResult> => {
  const jwt = await appleAuthorization(env);
  if (!jwt) return failed(null, "APNs is not configured");
  const host =
    env.APNS_ENVIRONMENT === "development" ? "api.sandbox.push.apple.com" : "api.push.apple.com";
  const result = await fetch(`https://${host}/3/device/${encodeURIComponent(token)}`, {
    method: "POST",
    signal: AbortSignal.timeout(10000),
    headers: {
      authorization: "bearer " + jwt,
      "apns-topic": "sh.opentab",
      "apns-push-type": "alert",
    },
    body: JSON.stringify(
      "sealed" in tab
        ? {
            aps: {
              alert: { title: "OpenTab", body: "You received a tab" },
              sound: "default",
              "mutable-content": 1,
            },
            sealed: tab.sealed,
          }
        : {
            aps: { alert: { title: "OpenTab", body: tab.title ?? tab.url }, sound: "default" },
            url: tab.url,
          },
    ),
  });
  if (result.ok) return { status: "sent" };
  // BadDeviceToken can also mean a wrong APNS_ENVIRONMENT, so only 410 counts as unregistered.
  if (result.status === 410) return { status: "unregistered" };
  const body: unknown = await result.json().catch(() => null);
  return failed(result.status, Schema.is(AppleError)(body) ? body.reason : "Unknown APNs error");
};

export const sendEncrypted = (
  env: Env,
  platform: "android" | "ios",
  token: string,
  sealed: string,
) => (platform === "ios" ? sendApple(env, token, { sealed }) : sendAndroid(env, token, { sealed }));

// Match the rejected token so a newer registration survives. Keep the preview key: it blocks
// a downgrade to plaintext alerts.
export const forget = (env: Env, token: string) =>
  database(env).update(device).set({ pushToken: null }).where(eq(device.pushToken, token));

export const notify = (env: Env) => (platform: "ios" | "android", token: string, tab: Send) => {
  const unavailable = () =>
    new Unavailable({ message: "The push service could not accept the tab." });
  return Effect.tryPromise({
    try: async () => {
      const result = await (platform === "ios" ? sendApple : sendAndroid)(env, token, tab);
      if (result.status === "unregistered") await forget(env, token);
      if (result.status !== "sent") console.warn("Notification failed.", result);
      return result.status === "sent";
    },
    catch: unavailable,
  }).pipe(Effect.flatMap((ok) => (ok ? Effect.void : Effect.fail(unavailable()))));
};
