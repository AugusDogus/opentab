import { Schema } from "effect";
import { EncryptJWT, jwtDecrypt } from "jose";
import { RelayRegistration, type Send } from "@opentab/core/api";
import { digest } from "./auth";
import type { Env } from "./env";
import { sealPreview } from "./preview";
import { forget, sendEncrypted, type PushResult } from "./push";

const Address = Schema.Union([
  Schema.Struct({
    platform: Schema.Literal("ios"),
    token: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64,256}$/)),
  }),
  Schema.Struct({
    platform: Schema.Literal("android"),
    token: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_:.-]{64,1024}$/)),
  }),
]);
export const validAddress = Schema.is(Address);
const Envelope = Schema.Struct({
  handle: RelayRegistration.fields.handle,
  sealed: Schema.String.check(Schema.isPattern(/^(?:[A-Za-z0-9+/]{1403}=|[A-Za-z0-9+/]{2896})$/)),
});
const encoder = new TextEncoder();
const audience = "opentab-push-v1";

// Only the hosted relay knows the routing key. It never receives the phone's preview key.
async function routingKey(secret: string) {
  const root = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, [
    "deriveBits",
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(32),
        info: encoder.encode(audience),
      },
      root,
      256,
    ),
  );
}

export async function relay(request: Request, env: Env, path: string) {
  const invalid = () => new Response(null, { status: 400 });
  const limited = () => new Response(null, { status: 429 });
  if (env.SELF_HOSTED === "true" || !env.RELAY_LIMIT || !env.BETTER_AUTH_SECRET)
    return new Response(null, { status: 404 });
  if (
    request.method !== "POST" ||
    !request.headers.get("content-type")?.startsWith("application/json") ||
    Number(request.headers.get("content-length") ?? Infinity) > 6144
  )
    return invalid();
  // Cross-zone Worker requests share a Cloudflare IP. Limit sends by the destination below.
  if (path === "/api/relay/register") {
    const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
    if (!(await env.RELAY_LIMIT.limit({ key: "ip:" + ip })).success) return limited();
  }
  const input: unknown = await request.json().catch(() => null);
  const key = await routingKey(env.BETTER_AUTH_SECRET);
  if (path === "/api/relay/register" && validAddress(input)) {
    const handle = await new EncryptJWT({ platform: input.platform, token: input.token })
      .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime("30d")
      .encrypt(key);
    return Response.json({ handle }, { headers: { "cache-control": "no-store" } });
  }
  if (path !== "/api/relay/send" || !Schema.is(Envelope)(input)) return invalid();
  const address = await jwtDecrypt(input.handle, key, {
    audience,
    keyManagementAlgorithms: ["dir"],
    contentEncryptionAlgorithms: ["A256GCM"],
    requiredClaims: ["exp"],
  }).then(
    ({ payload }) => payload,
    () => null,
  );
  if (!validAddress(address)) return invalid();
  if (!(await env.RELAY_LIMIT.limit({ key: "device:" + (await digest(address.token)) })).success)
    return limited();
  const result = await sendEncrypted(env, address.platform, address.token, input.sealed);
  return new Response(null, { status: result.status === "sent" ? 204 : 502 });
}

export async function sendPreview(
  env: Env,
  platform: "ios" | "android",
  registration: string,
  publicKey: string | null,
  id: string,
  tab: Send,
): Promise<PushResult> {
  if (publicKey !== null) {
    const sealed = await sealPreview({ publicKey }, id, tab);
    if (env.SELF_HOSTED === "true") return forward(registration, sealed);
    const result = await sendEncrypted(env, platform, registration, sealed);
    if (result.status === "unregistered") await forget(env, registration);
    return result;
  }
  if (env.SELF_HOSTED !== "true") throw new Error("Missing public key");
  const saved: unknown = JSON.parse(registration);
  if (!Schema.is(RelayRegistration)(saved)) throw new Error("Invalid relay registration");
  return forward(saved.handle, await sealPreview(saved, id, tab));
}

async function forward(handle: string, sealed: string): Promise<PushResult> {
  const response = await fetch("https://opentab.sh/api/relay/send", {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ handle, sealed }),
  });
  return response.ok
    ? { status: "sent" }
    : { status: "failed", code: response.status, reason: "Relay rejected preview" };
}
