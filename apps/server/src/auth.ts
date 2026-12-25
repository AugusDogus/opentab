import { timingSafeEqual } from "node:crypto";
import { betterAuth, type BetterAuthOptions } from "better-auth/minimal";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { decryptOAuthToken } from "better-auth/oauth2";
import { and, eq, gt, lt } from "drizzle-orm";
import { Schema } from "effect";
import { SignJWT, importPKCS8 } from "jose";
import * as schema from "@opentab/db";
import { Platform } from "@opentab/core/api";
import { database, type Env } from "./env";

function appleProvider(env: Env) {
  const {
    APPLE_CLIENT_ID: clientId,
    APPLE_TEAM_ID: team,
    APPLE_KEY_ID: kid,
    APPLE_PRIVATE_KEY: pem,
  } = env;
  if (!clientId) return undefined;
  if (!team || !kid || !pem)
    return env.APPLE_CLIENT_SECRET
      ? { clientId, clientSecret: env.APPLE_CLIENT_SECRET }
      : undefined;

  return async () => {
    const key = await importPKCS8(pem.replaceAll("\\n", "\n"), "ES256");
    const clientSecret = await new SignJWT()
      .setProtectedHeader({ alg: "ES256", kid })
      .setIssuer(team)
      .setSubject(clientId)
      .setAudience("https://appleid.apple.com")
      .setIssuedAt()
      .setExpirationTime("1d")
      .sign(key);
    return { clientId, clientSecret };
  };
}

const auth = (env: Env) =>
  betterAuth<BetterAuthOptions>({
    database: drizzleAdapter(database(env), { provider: "sqlite", schema }),
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    trustedOrigins: [env.BETTER_AUTH_URL, "https://appleid.apple.com"],
    socialProviders: {
      github:
        env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET
          ? { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET }
          : undefined,
      apple: appleProvider(env),
      google:
        env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
          ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET }
          : undefined,
    },
  });

// Account deletion must succeed even when Apple cannot be reached, so failures are only logged.
export async function revokeApple(env: Env, refreshToken: string) {
  try {
    const provider = appleProvider(env);
    const apple = typeof provider === "function" ? await provider() : provider;
    if (!apple) return;
    const response = await fetch("https://appleid.apple.com/auth/revoke", {
      method: "POST",
      body: new URLSearchParams({
        client_id: apple.clientId,
        client_secret: apple.clientSecret,
        token: await decryptOAuthToken(refreshToken, await auth(env).$context),
        token_type_hint: "refresh_token",
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) console.error("Apple token revocation failed", response.status);
  } catch (cause) {
    console.error("Apple token revocation failed", cause instanceof Error ? cause.name : "unknown");
  }
}

export const digest = async (input: string) => {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
};
const Challenge = Schema.Struct({
  platform: Platform,
  challenge: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});
const CodeGrant = Schema.Struct({
  ...Challenge.fields,
  accessCode: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)),
});
const reviewPrefix = "review:";
export const isReviewAccount = (id: string) => id.startsWith(reviewPrefix);

export function reviewEnabled(env: Env, id: string) {
  return (
    isReviewAccount(id) &&
    env.REVIEW_CODE_HASHES?.split(",").includes(id.slice(reviewPrefix.length))
  );
}

async function reviewAccount(env: Env, input: unknown) {
  if (!Schema.is(CodeGrant)(input)) return;
  const hash = await digest(input.accessCode);
  const id = reviewPrefix + hash;
  if (!reviewEnabled(env, id)) return;
  // The code chooses a separate account. No email or user ID is accepted from the client.
  await database(env)
    .insert(schema.user)
    .values({
      id,
      email: hash + "@review.invalid",
      name: "OpenTab Review",
    })
    .onConflictDoNothing({ target: schema.user.id });
  return id;
}
export const privateOwner = "private-owner";
export function pairingMode(env: Env) {
  return env.SELF_HOSTED === "true" && !!env.SETUP_CODE;
}

async function pair(env: Env, input: unknown) {
  if (!env.SETUP_CODE || !Schema.is(CodeGrant)(input)) return;
  const encoder = new TextEncoder();
  if (!timingSafeEqual(encoder.encode(env.SETUP_CODE), encoder.encode(input.accessCode))) return;
  await database(env)
    .insert(schema.user)
    .values({
      id: privateOwner,
      name: "Private OpenTab",
      email: "owner@opentab.invalid",
    })
    .onConflictDoNothing({ target: schema.user.id });
  return privateOwner;
}

const Exchange = Schema.Struct({
  verifier: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  code: Schema.NonEmptyString,
  name: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
});
const invalid = () =>
  Response.json(
    { message: "This sign-in is invalid or expired. Start again in OpenTab." },
    { status: 400 },
  );
export async function authorize(request: Request, env: Env) {
  const path = new URL(request.url).pathname;
  const pairing = pairingMode(env);
  if (pairing && path !== "/api/pair" && path !== "/api/exchange") return invalid();
  if (path.startsWith("/api/auth/")) return auth(env).handler(request);
  if (
    request.method !== "POST" ||
    !request.headers.get("content-type")?.startsWith("application/json")
  )
    return invalid();
  const db = database(env);
  const input: unknown = await request.json().catch(() => null);
  const { grant, device } = schema;
  if (
    (path === "/api/grant" || path === "/api/review" || (pairing && path === "/api/pair")) &&
    request.headers.get("origin") === env.BETTER_AUTH_URL &&
    Schema.is(Challenge)(input)
  ) {
    const session =
      path === "/api/grant" ? await auth(env).api.getSession({ headers: request.headers }) : null;
    if (
      env.SELF_HOSTED === "true" &&
      !pairing &&
      (!session?.user.emailVerified ||
        session.user.email.toLowerCase() !== env.OWNER_EMAIL?.trim().toLowerCase())
    ) {
      return Response.json(
        { message: "Only the server owner can connect devices." },
        { status: 403 },
      );
    }
    const userId = pairing
      ? await pair(env, input)
      : path === "/api/review"
        ? await reviewAccount(env, input)
        : session?.user.id;
    if (!userId) return invalid();
    const code = crypto.randomUUID();
    const redirect =
      input.platform === "browser" ? `${env.BETTER_AUTH_URL}/auth/success/` : "opentab://login";
    await db.batch([
      db.delete(grant).where(lt(grant.expiresAt, Date.now())),
      db.delete(device).where(lt(device.expiresAt, Date.now())),
      db.insert(grant).values({
        code,
        challenge: input.challenge,
        platform: input.platform,
        userId,
        expiresAt: Date.now() + 120_000,
      }),
    ]);
    return Response.json(
      { redirect: redirect + (input.platform === "browser" ? "#" : "?code=") + code },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
  if (path === "/api/exchange" && Schema.is(Exchange)(input)) {
    const [issued] = await db
      .delete(grant)
      .where(
        and(
          eq(grant.code, input.code),
          eq(grant.challenge, await digest(input.verifier)),
          gt(grant.expiresAt, Date.now()),
        ),
      )
      .returning();
    if (!issued || pairing !== (issued.userId === privateOwner)) return invalid();
    const review = isReviewAccount(issued.userId);
    if (review && !reviewEnabled(env, issued.userId)) return invalid();
    const token = crypto.randomUUID() + crypto.randomUUID();
    await db.insert(device).values({
      id: crypto.randomUUID(),
      platform: issued.platform,
      userId: issued.userId,
      name: input.name,
      tokenHash: await digest(token),
      expiresAt: Date.now() + (review ? 1 : 400) * 86_400_000,
    });
    return Response.json({ token }, { headers: { "Cache-Control": "no-store" } });
  }
  return invalid();
}
