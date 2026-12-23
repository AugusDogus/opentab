import { Schema } from "effect";
import { EncryptJWT, jwtDecrypt } from "jose";
import { RelayRegistration, type Send } from "@opentab/core/api";
import { digest } from "./auth";
import type { Env } from "./env";
import { sendEncrypted } from "./push";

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
const Envelope = Schema.Struct({
  handle: RelayRegistration.fields.handle,
  sealed: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9+/]{1403}=$/)),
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
  if (path === "/api/relay/register" && Schema.is(Address)(input)) {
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
  if (!Schema.is(Address)(address)) return invalid();
  if (!(await env.RELAY_LIMIT.limit({ key: "device:" + (await digest(address.token)) })).success)
    return limited();
  const sent = await sendEncrypted(env, address.platform, address.token, input.sealed);
  return new Response(null, { status: sent ? 204 : 502 });
}

// Private Worker only. The URL stays in the inbox. Pad previews to hide title length.
export async function sendPreview(registration: string, id: string, tab: Send) {
  const saved: unknown = JSON.parse(registration);
  if (!Schema.is(RelayRegistration)(saved)) throw new Error("Invalid relay registration");
  const key = await crypto.subtle.importKey(
    "raw",
    Uint8Array.from(atob(saved.key), (c) => c.charCodeAt(0)),
    "AES-GCM",
    false,
    ["encrypt"],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const title = Array.from(tab.title?.trim() || new URL(tab.url).hostname)
    .slice(0, 150)
    .join("");
  const message = new Uint8Array(1024).fill(32);
  message.set(encoder.encode(JSON.stringify({ id, title })));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, message);
  const sealed = btoa(String.fromCharCode(...iv, ...new Uint8Array(encrypted)));
  const response = await fetch("https://opentab.sh/api/relay/send", {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ handle: saved.handle, sealed }),
  });
  if (!response.ok) throw new Error("Relay rejected preview");
}
