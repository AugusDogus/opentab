import { SignJWT, importPKCS8 } from "jose";
import { Effect, Schema } from "effect";
import { Unavailable, type Send } from "@opentab/core/api";
import type { Env } from "./env";

const Access = Schema.Struct({ access_token: Schema.NonEmptyString });
const google = "https://oauth2.googleapis.com/token";
type Preview = { sealed: string };
const sendAndroid = async (env: Env, token: string, tab: Send | Preview) => {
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
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  if (!response.ok) return false;
  const access: unknown = await response.json();
  if (!Schema.is(Access)(access)) return false;
  const result = await fetch(
    `https://fcm.googleapis.com/v1/projects/${env.FCM_PROJECT_ID}/messages:send`,
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + access.access_token,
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
  return result.ok;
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

const sendApple = async (env: Env, token: string, tab: Send | Preview) => {
  const jwt = await appleAuthorization(env);
  if (!jwt) return false;
  const host =
    env.APNS_ENVIRONMENT === "development" ? "api.sandbox.push.apple.com" : "api.push.apple.com";
  const result = await fetch(`https://${host}/3/device/${encodeURIComponent(token)}`, {
    method: "POST",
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
  return result.ok;
};

export const sendEncrypted = (
  env: Env,
  platform: "android" | "ios",
  token: string,
  sealed: string,
) => (platform === "ios" ? sendApple(env, token, { sealed }) : sendAndroid(env, token, { sealed }));

export const notify = (env: Env) => (platform: "ios" | "android", token: string, tab: Send) => {
  const failed = () => new Unavailable({ message: "The push service could not accept the tab." });
  return Effect.tryPromise({
    try: () => (platform === "ios" ? sendApple(env, token, tab) : sendAndroid(env, token, tab)),
    catch: failed,
  }).pipe(Effect.flatMap((ok) => (ok ? Effect.void : Effect.fail(failed()))));
};
