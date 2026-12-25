import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { Response as WorkerResponse, Miniflare, convertV4MiniflareOptions } from "miniflare";
import { Schema } from "effect";
import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";
import { jwtVerify } from "jose";
import { Profile, Tab } from "@opentab/core/api";

const notifications: unknown[] = [];
const appleReview = randomUUID().replaceAll("-", "");
const playReview = randomUUID().replaceAll("-", "");
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const appleKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
let appleSecret: string | null = null;
const revocations: Record<string, string>[] = [];
const previews: string[] = [];
const logs: string[] = [];
const setupCode = randomUUID().replaceAll("-", "");
const createRuntime = (owner?: string, pairing = false) =>
  new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      handleStructuredLogs: ({ message }) => logs.push(message),
      unsafeInspectDurableObjects: true,
      scriptPath: fileURLToPath(new URL("../build/worker.js", import.meta.url)),
      compatibilityDate: "2026-10-01",
      compatibilityFlags: ["nodejs_compat"],
      d1Databases: ["DB"],
      durableObjects: { INBOX: { className: "Inbox", useSQLite: true } },
      ratelimits: { RELAY_LIMIT: { namespace_id: "82301", simple: { limit: 30, period: 60 } } },
      bindings: {
        ...(pairing ? { SETUP_CODE: setupCode } : {}),
        ...(owner === undefined
          ? { BETTER_AUTH_URL: "https://test.local" }
          : { SELF_HOSTED: "true", OWNER_EMAIL: owner }),
        BETTER_AUTH_SECRET: randomUUID(),
        REVIEW_CODE_HASHES: [hash(appleReview), hash(playReview)].join(","),
        GITHUB_CLIENT_ID: "fixture",
        GITHUB_CLIENT_SECRET: "fixture",
        APPLE_CLIENT_ID: "test.web",
        APPLE_TEAM_ID: "test-team",
        APPLE_KEY_ID: "sign-in",
        APPLE_PRIVATE_KEY: appleKey.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        APNS_ENVIRONMENT: "development",
        APNS_TEAM_ID: "test",
        APNS_KEY_ID: "test",
        APNS_PRIVATE_KEY: generateKeyPairSync("ec", { namedCurve: "P-256" })
          .privateKey.export({ type: "pkcs8", format: "pem" })
          .toString(),
        FCM_PROJECT_ID: "test",
        FCM_CLIENT_EMAIL: "push@example.org",
        FCM_PRIVATE_KEY: generateKeyPairSync("rsa", { modulusLength: 2048 })
          .privateKey.export({ type: "pkcs8", format: "pem" })
          .toString(),
      },
      async outboundService(request) {
        switch (request.url) {
          case "https://opentab.sh/api/relay/send":
            previews.push(await request.text());
            return new WorkerResponse(null, { status: 503 });
          case "https://api.sandbox.push.apple.com/3/device/" + "f".repeat(64):
            notifications.push(await request.json());
            return new WorkerResponse(null, { status: 503 });
          case "https://api.sandbox.push.apple.com/3/device/" + "a".repeat(64):
          case "https://api.sandbox.push.apple.com/3/device/" + "1".repeat(64):
            notifications.push(await request.json());
            return WorkerResponse.json({});
          case "https://appleid.apple.com/auth/token":
            appleSecret = new URLSearchParams(await request.text()).get("client_secret");
            return WorkerResponse.json({ error: "invalid_grant" }, { status: 400 });
          case "https://appleid.apple.com/auth/revoke": {
            const form = Object.fromEntries(new URLSearchParams(await request.text()));
            revocations.push(form);
            return new WorkerResponse(null, { status: form.token === "apple-down" ? 503 : 200 });
          }
          case "https://github.com/login/oauth/access_token":
            return WorkerResponse.json({ access_token: "mock", token_type: "bearer" });
          case "https://api.github.com/user":
            return WorkerResponse.json({ id: 42, login: "sample", email: "sample@example.org" });
          case "https://api.github.com/user/emails":
            return WorkerResponse.json([
              { email: "sample@example.org", verified: true, primary: true },
            ]);
          case "https://oauth2.googleapis.com/token":
            return WorkerResponse.json({ access_token: "push" });
          case "https://fcm.googleapis.com/v1/projects/test/messages:send":
          case "https://api.sandbox.push.apple.com/3/device/abc123":
            notifications.push(await request.json());
            return WorkerResponse.json({});
          default:
            throw new Error("Unexpected outbound request");
        }
      },
    }),
  );
const runtime = createRuntime();
const call = (path: string, token: string, body?: Record<string, unknown>) =>
  runtime.dispatchFetch("https://test.local" + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
const getProfile = async (token: string) =>
  Schema.decodeUnknownSync(Profile)(await (await call("/v1/profile", token)).json());
const pending = async (token: string) =>
  Schema.decodeUnknownSync(Schema.Array(Tab))(await (await call("/v1/pending", token)).json());

async function migrate(instance: Miniflare) {
  const db = await instance.getD1Database("DB");
  const directory = new URL("../../../packages/db/migrations/", import.meta.url);
  for (const file of readdirSync(directory)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    const migration = readFileSync(new URL(file, directory), "utf8");
    for (const sql of migration.split("--> statement-breakpoint"))
      await db.prepare(sql.trim()).run();
  }
  return db;
}
beforeAll(async () => {
  const db = await migrate(runtime);
  for (const id of [
    "alice",
    "bob",
    "push",
    "routing",
    "neighbor",
    "offline",
    "hybrid",
    "failure",
    "expiry",
  ]) {
    await db
      .prepare("INSERT INTO user(id,name,email) VALUES (?,?,?)")
      .bind(id, id, id + "@example.org")
      .run();
  }
});
afterAll(() => runtime.dispose());

async function register(user: string, platform: string) {
  const db = await runtime.getD1Database("DB");
  const code = randomUUID();
  const verifier = hash(randomUUID());
  await db
    .prepare("INSERT INTO grant(code,user_id,challenge,platform,expires_at) VALUES (?,?,?,?,?)")
    .bind(code, user, hash(verifier), platform, Date.now() + 60000)
    .run();
  const exchange = (proof: string) =>
    call("/api/exchange", "", { code, verifier: proof, name: platform });
  expect((await exchange(hash("wrong"))).status).toBe(400);
  const response = await exchange(verifier);
  expect(response.status).toBe(200);
  const token = Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String }))(
    await response.json(),
  ).token;
  expect((await exchange(verifier)).status).toBe(400);
  return token;
}

it("requires a device credential and prevents sign-in without a browser session", async () => {
  expect((await call("/v1/profile", "bad")).status).toBe(401);
  const response = await runtime.dispatchFetch("https://test.local/api/grant", {
    method: "POST",
    headers: { origin: "https://test.local", "content-type": "application/json" },
    body: JSON.stringify({ platform: "browser", challenge: hash("proof") }),
  });
  expect(response.status).toBe(400);
});

it("scopes reusable review codes to isolated accounts and one-use device grants", async () => {
  const origin = "https://test.local";
  const proof = hash(randomUUID());
  const start = (accessCode: string, platform = "ios", from = origin) =>
    runtime.dispatchFetch(origin + "/api/review", {
      method: "POST",
      headers: { origin: from, "content-type": "application/json" },
      body: JSON.stringify({ accessCode, platform, challenge: hash(proof), userId: "alice" }),
    });
  expect((await start(hash(appleReview))).status).toBe(400);
  expect((await start("0".repeat(32))).status).toBe(400);
  expect((await start(appleReview, "android", "https://elsewhere.test")).status).toBe(400);
  expect((await start(appleReview, "unknown")).status).toBe(400);
  const signIn = async (accessCode: string, platform: string) => {
    const response = await start(accessCode, platform);
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toBeNull();
    const { redirect } = Schema.decodeUnknownSync(Schema.Struct({ redirect: Schema.String }))(
      await response.json(),
    );
    expect(redirect).not.toContain(accessCode);
    const url = new URL(redirect);
    const code = url.searchParams.get("code") ?? url.hash.slice(1);
    const exchange = (verifier: string) =>
      call("/api/exchange", "", { verifier, code, name: platform });
    expect((await exchange("invalid")).status).toBe(400);
    const session = await exchange(proof);
    const token = Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String }))(
      await session.json(),
    ).token;
    expect((await exchange(proof)).status).toBe(400);
    return token;
  };
  const phone = await signIn(appleReview, "ios");
  const browser = await signIn(appleReview, "browser");
  const other = await signIn(playReview, "android");
  expect((await getProfile(phone)).devices).toHaveLength(2);
  expect((await getProfile(other)).devices).toHaveLength(1);
  expect((await getProfile(phone)).name).toBe("OpenTab Review");
  const url = "https://example.com/";
  expect(
    (await call("/v1/send", phone, { url, target: (await getProfile(other)).current })).status,
  ).toBe(400);
  expect((await call("/v1/send", phone, { url })).status).toBe(200);
  expect(await pending(browser)).toMatchObject([{ url }]);
  expect((await call("/v1/delete-account", phone, {})).status).toBe(200);
  expect((await call("/v1/profile", browser)).status).toBe(401);
  const fresh = await signIn(appleReview, "ios");
  expect((await getProfile(fresh)).devices).toHaveLength(1);
  expect((await getProfile(other)).devices).toHaveLength(1);
});

it("keeps pending tabs scoped to the recipient and revokes removed devices", async () => {
  const phone = await register("alice", "android");
  const browser = await register("alice", "browser");
  const other = await register("bob", "browser");
  const { current } = await getProfile(browser);
  const foreign = (await getProfile(other)).current;
  const url = "https://example.org/read";
  expect((await getProfile(phone)).devices).toHaveLength(2);
  expect((await call("/v1/remove", phone, { id: foreign })).status).toBe(400);
  expect((await call("/v1/send", phone, { target: foreign, url })).status).toBe(400);
  expect((await call("/v1/send", browser, { target: current, url })).status).toBe(400);
  expect((await call("/v1/send", phone, { url: "javascript:alert(1)" })).status).toBe(400);
  expect(
    await (await call("/v1/send", phone, { url, title: "Read", target: current })).json(),
  ).toEqual({ accepted: 1, failed: 0 });
  expect(await pending(other)).toEqual([]);
  const [received] = await pending(browser);
  expect(received).toMatchObject({ url, title: "Read" });
  const id = received?.id;
  await call("/v1/ack", phone, { id });
  expect(await pending(browser)).toHaveLength(1);
  await call("/v1/ack", browser, { id });
  expect(await pending(browser)).toEqual([]);
  expect((await call("/v1/remove", phone, { id: current })).status).toBe(200);
  expect((await call("/v1/profile", browser)).status).toBe(401);
  expect((await call("/v1/delete-account", phone, {})).status).toBe(200);
  expect((await call("/v1/profile", phone)).status).toBe(401);
  expect((await getProfile(other)).devices).toHaveLength(1);
});

it("drains an offline browser in FIFO batches without a D1 queue", async () => {
  const db = await runtime.getD1Database("DB");
  expect(
    await db.prepare("SELECT name FROM sqlite_master WHERE name = 'pending_tab'").first(),
  ).toBeNull();
  const sender = await register("offline", "ios");
  const receiver = await register("offline", "browser");
  const urls = Array.from({ length: 51 }, (_, index) => "https://example.org/" + index);
  for (const url of urls) expect((await call("/v1/send", sender, { url })).status).toBe(200);
  const socket = await connectBrowser(receiver);
  try {
    const batch = await pending(receiver);
    expect(batch.map((tab) => tab.url)).toEqual(urls.slice(0, 50));
    expect(await pending(receiver)).toEqual(batch);
    for (const { id } of batch) expect((await call("/v1/ack", receiver, { id })).status).toBe(200);
    expect((await pending(receiver)).map((tab) => tab.url)).toEqual(urls.slice(50));
  } finally {
    socket.close();
  }
});

async function connectBrowser(target: string) {
  const url = new URL("/v1/live", await runtime.ready);
  url.protocol = "ws:";
  const socket = new WebSocket(url, ["opentab", target]);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  return socket;
}

it("routes within one account and closes only revoked sockets", async () => {
  const sender = await register("routing", "browser");
  const first = await register("routing", "browser");
  const second = await register("routing", "browser");
  const neighbor = await register("neighbor", "browser");
  const firstId = (await getProfile(first)).current;
  const listen = async (token: string) => {
    const socket = await connectBrowser(token);
    const messages: unknown[] = [];
    socket.addEventListener("message", (event) => messages.push(event.data));
    return { socket, messages };
  };
  const source = await listen(sender);
  const a = await listen(first);
  const b = await listen(second);
  const other = await listen(neighbor);
  const url = "https://example.org/page";
  try {
    expect((await call("/v1/send", sender, { url, target: firstId })).status).toBe(200);
    await vi.waitFor(() => expect(a.messages).toEqual(["pending"]));
    expect(await pending(second)).toEqual([]);
    expect(await (await call("/v1/send", sender, { url })).json()).toEqual({
      accepted: 2,
      failed: 0,
    });
    await vi.waitFor(() => expect(b.messages).toEqual(["pending"]));
    await vi.waitFor(() => expect(a.messages).toEqual(["pending", "pending"]));
    expect(source.messages).toEqual([]);
    expect(other.messages).toEqual([]);
    const firstQueue = await pending(first);
    const secondQueue = await pending(second);
    expect(firstQueue).toHaveLength(2);
    expect(secondQueue).toHaveLength(1);
    const id = secondQueue[0]?.id;
    expect(id).toBeDefined();
    expect(firstQueue.map((tab) => tab.id)).not.toContain(id);
    expect((await call("/v1/ack", first, { id })).status).toBe(200);
    expect(await pending(second)).toEqual(secondQueue);
    expect((await call("/v1/ack", second, { id })).status).toBe(200);
    expect(await pending(second)).toEqual([]);
    expect(await pending(first)).toEqual(firstQueue);
    expect((await call("/v1/remove", sender, { id: firstId })).status).toBe(200);
    await vi.waitFor(() => expect(a.socket.readyState).toBeGreaterThanOrEqual(WebSocket.CLOSING));
    expect(source.socket.readyState).toBe(WebSocket.OPEN);
    expect(b.socket.readyState).toBe(WebSocket.OPEN);
    expect((await call("/v1/send", sender, { url })).status).toBe(200);
    await vi.waitFor(() => expect(b.messages).toEqual(["pending", "pending"]));
    expect((await call("/v1/delete-account", sender, {})).status).toBe(200);
    await vi.waitFor(() => {
      expect(source.socket.readyState).toBeGreaterThanOrEqual(WebSocket.CLOSING);
      expect(b.socket.readyState).toBeGreaterThanOrEqual(WebSocket.CLOSING);
    });
    other.socket.send("ping");
    await vi.waitFor(() => expect(other.messages).toEqual(["pong"]));
  } finally {
    for (const entry of [source, a, b, other]) entry.socket.close();
  }
});

it("signals an online browser without putting links on the socket", async () => {
  const source = await register("bob", "ios");
  const target = await register("bob", "browser");
  const socket = await connectBrowser(target);
  try {
    const pong = new Promise((resolve) =>
      socket.addEventListener("message", (event) => resolve(event.data), { once: true }),
    );
    socket.send("ping");
    expect(await pong).toBe("pong");
    const wake = new Promise((resolve) =>
      socket.addEventListener("message", (event) => resolve(event.data), { once: true }),
    );
    const response = await call("/v1/send", source, {
      url: "https://example.org/",
      target: (await getProfile(target)).current,
    });
    expect(response.status).toBe(200);
    expect(await wake).toBe("pending");
    expect(await pending(target)).toHaveLength(1);
  } finally {
    socket.close();
  }
});

it("does not redirect users to a provider without credentials", async () => {
  const origin = "https://test.local";
  const response = await runtime.dispatchFetch(origin + "/api/auth/sign-in/social", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ provider: "google", callbackURL: "/login/?confirm=1" }),
  });
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({ code: "PROVIDER_NOT_FOUND" });
});

it("exchanges Apple's form post with a short-lived client secret for the web Services ID", async () => {
  const origin = "https://test.local";
  const start = await runtime.dispatchFetch(origin + "/api/auth/sign-in/social", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ provider: "apple", callbackURL: "/login/?confirm=1" }),
  });
  expect(start.status).toBe(200);
  const redirect = Schema.decodeUnknownSync(Schema.Struct({ url: Schema.String }))(
    await start.json(),
  );
  const url = new URL(redirect.url);
  expect(url.origin).toBe("https://appleid.apple.com");
  expect(url.searchParams.get("client_id")).toBe("test.web");
  expect(url.searchParams.get("response_mode")).toBe("form_post");
  expect(url.searchParams.get("redirect_uri")).toBe(origin + "/api/auth/callback/apple");
  const state = Schema.decodeUnknownSync(Schema.NonEmptyString)(url.searchParams.get("state"));
  const post = await runtime.dispatchFetch(origin + "/api/auth/callback/apple", {
    method: "POST",
    headers: { origin: url.origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: "fixture", state }).toString(),
    redirect: "manual",
  });
  const callback = Schema.decodeUnknownSync(Schema.NonEmptyString)(post.headers.get("location"));
  expect(new URL(callback).pathname).toBe("/api/auth/callback/apple");
  const cookie = start.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  await runtime.dispatchFetch(callback, { redirect: "manual", headers: { cookie } });
  const { protectedHeader, payload } = await jwtVerify(appleSecret ?? "", appleKey.publicKey, {
    algorithms: ["ES256"],
    issuer: "test-team",
    subject: "test.web",
    audience: "https://appleid.apple.com",
    requiredClaims: ["iat", "exp"],
  });
  expect(protectedHeader.kid).toBe("sign-in");
  expect(payload.exp).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 86400);
});

it.each(["apple-refresh", "apple-down"])(
  "deletes the account and asks Apple to revoke %s",
  async (refreshToken) => {
    const db = await runtime.getD1Database("DB");
    await db
      .prepare("INSERT INTO user(id,name,email) VALUES (?,?,?)")
      .bind(refreshToken, refreshToken, refreshToken + "@example.org")
      .run();
    await db
      .prepare(
        "INSERT INTO account(id,account_id,provider_id,user_id,refresh_token,updated_at) VALUES (?,?,'apple',?,?,?)",
      )
      .bind(refreshToken, refreshToken, refreshToken, refreshToken, Date.now())
      .run();
    revocations.length = 0;
    const phone = await register(refreshToken, "ios");
    expect((await call("/v1/delete-account", phone, {})).status).toBe(200);
    expect(
      await db.prepare("SELECT id FROM user WHERE id = ?").bind(refreshToken).first(),
    ).toBeNull();
    expect(revocations).toMatchObject([
      { client_id: "test.web", token: refreshToken, token_type_hint: "refresh_token" },
    ]);
    await jwtVerify(revocations[0]?.client_secret ?? "", appleKey.publicKey, {
      subject: "test.web",
    });
  },
);

it("keeps the Apple authorization when the account cannot be deleted", async () => {
  const db = await runtime.getD1Database("DB");
  await db
    .prepare("INSERT INTO user(id,name,email) VALUES (?,?,?)")
    .bind("apple-stuck", "apple-stuck", "apple-stuck@example.org")
    .run();
  await db
    .prepare(
      "INSERT INTO account(id,account_id,provider_id,user_id,refresh_token,updated_at) VALUES (?,?,'apple',?,?,?)",
    )
    .bind("apple-stuck", "apple-stuck", "apple-stuck", "apple-stuck", Date.now())
    .run();
  const phone = await register("apple-stuck", "ios");
  await db
    .prepare(
      "CREATE TRIGGER stuck BEFORE DELETE ON user WHEN OLD.id = 'apple-stuck' BEGIN SELECT RAISE(ABORT, 'stuck'); END",
    )
    .run();
  revocations.length = 0;
  try {
    expect((await call("/v1/delete-account", phone, {})).status).toBe(503);
    expect(revocations).toEqual([]);
  } finally {
    await db.prepare("DROP TRIGGER stuck").run();
  }
});

async function githubGrant(
  instance: Miniflare,
  origin: string,
  platform: string,
  verifier: string,
) {
  const headers = { origin, "content-type": "application/json" };
  const start = await instance.dispatchFetch(origin + "/api/auth/sign-in/social", {
    method: "POST",
    headers,
    body: JSON.stringify({ provider: "github", callbackURL: "/login/?confirm=1" }),
  });
  const redirect = Schema.decodeUnknownSync(Schema.Struct({ url: Schema.String }))(
    await start.json(),
  );
  expect(new URL(redirect.url).searchParams.get("redirect_uri")).toBe(
    origin + "/api/auth/callback/github",
  );
  const state = new URL(redirect.url).searchParams.get("state");
  const cookies = (values: string[]) => values.map((value) => value.split(";")[0]).join("; ");
  const callback = await instance.dispatchFetch(
    origin + "/api/auth/callback/github?code=sample&state=" + state,
    {
      redirect: "manual",
      headers: { cookie: cookies(start.headers.getSetCookie()) },
    },
  );
  expect(callback.headers.get("location")).toContain("/login/?confirm=1");
  return instance.dispatchFetch(origin + "/api/grant", {
    method: "POST",
    headers: { ...headers, cookie: cookies(callback.headers.getSetCookie()) },
    body: JSON.stringify({ platform, challenge: hash(verifier) }),
  });
}

it("connects a browser through Better Auth with a simulated GitHub provider", async () => {
  const origin = "https://test.local";
  const verifier = hash(randomUUID());
  const grant = await githubGrant(runtime, origin, "browser", verifier);
  expect(grant.status).toBe(200);
  const result = Schema.decodeUnknownSync(Schema.Struct({ redirect: Schema.String }))(
    await grant.json(),
  );
  const code = new URL(result.redirect).hash.slice(1);
  const exchange = await call("/api/exchange", "", { code, verifier, name: "Helium" });
  const session = Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String }))(
    await exchange.json(),
  );
  expect((await getProfile(session.token)).name).toBe("sample");
});

it("submits mobile notifications to FCM and APNs and keeps push tokens private", async () => {
  const browser = await register("push", "browser");
  const ios = await register("push", "ios");
  const android = await register("push", "android");
  const url = "https://example.org/share";
  expect((await call("/v1/push", ios, { token: "abc123" })).status).toBe(200);
  expect((await call("/v1/push", android, { token: "android-token" })).status).toBe(200);
  expect(await (await call("/v1/profile", browser)).text()).not.toContain("pushToken");
  expect(await (await call("/v1/send", browser, { url, title: "Shared" })).json()).toEqual({
    accepted: 2,
    failed: 0,
  });
  expect(notifications).toHaveLength(2);
  expect(notifications).toContainEqual({
    url,
    aps: { alert: { title: "OpenTab", body: "Shared" }, sound: "default" },
  });
  expect(notifications).toContainEqual({
    message: {
      token: "android-token",
      data: { url, title: "Shared" },
      android: { priority: "high" },
    },
  });
  expect((await call("/v1/push", ios, { token: null })).status).toBe(200);
  expect((await getProfile(browser)).devices.find((d) => d.platform === "ios")?.available).toBe(
    false,
  );
});

async function openHybrid(sealed: string, seed: Uint8Array) {
  const bytes = Buffer.from(sealed, "base64");
  expect(bytes.length).toBe(2172);
  const shared = xwing.decapsulate(bytes.subarray(0, 1120), seed);
  const root = await crypto.subtle.importKey("raw", new Uint8Array(shared), "HKDF", false, [
    "deriveKey",
  ]);
  const key = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(32),
      info: new TextEncoder().encode("opentab-preview-xwing-v1"),
    },
    root,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
  const data = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes.subarray(1120, 1132) },
    key,
    bytes.subarray(1132),
  );
  return Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String, title: Schema.String }))(
    JSON.parse(new TextDecoder().decode(data)),
  );
}

it("encrypts hosted previews per phone, keeps links in the recipient inbox and prevents downgrade", async () => {
  const browser = await register("hybrid", "browser");
  const ios = await register("hybrid", "ios");
  const android = await register("hybrid", "android");
  const apple = xwing.keygen();
  const google = xwing.keygen();
  const token = "a".repeat(64);
  const publicKey = Buffer.from(apple.publicKey).toString("base64");
  const registration = { token, publicKey };
  expect((await call("/v1/alerts", browser, registration)).status).toBe(400);
  expect((await call("/v1/alerts", ios, { ...registration, publicKey: "short" })).status).toBe(400);
  expect(
    (
      await call("/v1/alerts", ios, {
        ...registration,
        publicKey: Buffer.alloc(1216).toString("base64"),
      })
    ).status,
  ).toBe(400);
  expect((await call("/v1/push", ios, { token })).status).toBe(200);
  expect((await call("/v1/alerts", ios, registration)).status).toBe(200);
  expect((await call("/v1/push", ios, { token })).status).toBe(400);
  expect(
    (
      await call("/v1/alerts", android, {
        token: "b".repeat(128),
        publicKey: Buffer.from(google.publicKey).toString("base64"),
      })
    ).status,
  ).toBe(200);
  const profile = await (await call("/v1/profile", browser)).text();
  expect(profile).not.toContain(publicKey);
  expect(profile).not.toContain(token);
  const url = "https://example.org/" + "a".repeat(5000);
  const title = "Private 🍎";
  const offset = notifications.length;
  expect(await (await call("/v1/send", browser, { url, title })).json()).toEqual({
    accepted: 2,
    failed: 0,
  });
  await vi.waitFor(() => expect(notifications.length).toBe(offset + 2));
  const delivered = notifications.slice(offset);
  const Alert = Schema.Struct({ sealed: Schema.String });
  const Firebase = Schema.Struct({ message: Schema.Struct({ data: Alert }) });
  const apns = delivered.find(Schema.is(Alert));
  const fcm = delivered.find(Schema.is(Firebase));
  if (!apns || !fcm) throw new Error("Expected both APNs and FCM previews");
  for (const payload of delivered) {
    const raw = JSON.stringify(payload);
    expect(raw.length).toBeLessThan(4096);
    expect(raw).not.toContain(title);
    expect(raw).not.toContain("example.org");
  }
  await expect(openHybrid(apns.sealed, google.secretKey)).rejects.toThrow();
  const first = await openHybrid(apns.sealed, apple.secretKey);
  const second = await openHybrid(fcm.message.data.sealed, google.secretKey);
  expect(first.title).toBe(title);
  expect(second.title).toBe(title);
  expect(first.id).not.toBe(second.id);
  expect(await pending(ios)).toEqual([{ id: first.id, url, title }]);
  expect(await (await call("/v1/received", android, { id: first.id })).json()).toBeNull();
  expect((await call("/v1/ack", ios, { id: first.id })).status).toBe(200);
  expect(await pending(ios)).toEqual([]);
  // Rotate the token to a failing provider. An accepted tab stays queued without plaintext retries.
  const target = (await getProfile(ios)).current;
  expect((await call("/v1/alerts", ios, { token: "f".repeat(64), publicKey })).status).toBe(200);
  expect(await (await call("/v1/send", browser, { url, target })).json()).toEqual({
    accepted: 1,
    failed: 0,
  });
  await vi.waitFor(() => expect(notifications.length).toBe(offset + 3));
  const rotated = Schema.decodeUnknownSync(Alert)(notifications.at(-1));
  const encapsulation = (sealed: string) => Buffer.from(sealed, "base64").subarray(0, 1120);
  expect(encapsulation(rotated.sealed)).not.toEqual(encapsulation(apns.sealed));
  const queued = await openHybrid(rotated.sealed, apple.secretKey);
  expect(queued.title).toBe("example.org");
  expect(await pending(ios)).toEqual([{ id: queued.id, url, title: null }]);
  expect((await call("/v1/alerts", ios, registration)).status).toBe(200);
  const replacement = await register("hybrid", "ios");
  expect((await call("/v1/alerts", replacement, registration)).status).toBe(200);
  expect(
    (await getProfile(browser)).devices.filter((d) => d.platform === "ios" && d.available),
  ).toHaveLength(1);
  expect((await call("/v1/push", replacement, { token: null })).status).toBe(200);
  expect(
    (await getProfile(browser)).devices.filter((d) => d.platform === "ios" && d.available),
  ).toHaveLength(0);
});

it("limits private grants to the verified owner and queues mobile tabs without push", async () => {
  const origin = "https://private.example.org";
  const instance = createRuntime("Sample@example.org");
  const other = createRuntime("someone-else@example.org");
  const call = (path: string, token: string, body?: Record<string, unknown>) =>
    instance.dispatchFetch(origin + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + token, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
  const connect = async (platform: string) => {
    const verifier = hash(randomUUID());
    const grant = await githubGrant(instance, origin, platform, verifier);
    expect(grant.status).toBe(200);
    const { redirect } = Schema.decodeUnknownSync(Schema.Struct({ redirect: Schema.String }))(
      await grant.json(),
    );
    const url = new URL(redirect);
    if (platform === "browser") expect(url.origin).toBe(origin);
    const code = url.hash.slice(1) || url.searchParams.get("code");
    const session = await call("/api/exchange", "", { code, verifier, name: platform });
    return Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String }))(await session.json())
      .token;
  };
  try {
    await Promise.all([migrate(instance), migrate(other)]);
    expect((await githubGrant(other, origin, "browser", hash(randomUUID()))).status).toBe(403);
    const browser = await connect("browser");
    const phone = await connect("ios");
    const android = await connect("android");
    expect((await call("/v1/push", phone, { token: "abc123" })).status).toBe(400);
    const profile = Schema.decodeUnknownSync(Profile)(
      await (await call("/v1/profile", browser)).json(),
    );
    expect(profile.devices.filter((d) => d.available)).toHaveLength(3);
    const url = "https://example.org/private";
    expect(await (await call("/v1/send", browser, { url })).json()).toEqual({
      accepted: 2,
      failed: 0,
    });
    const pending = async (token: string) =>
      Schema.decodeUnknownSync(Schema.Array(Tab))(await (await call("/v1/pending", token)).json());
    const [tab] = await pending(phone);
    expect(tab?.url).toBe(url);
    await call("/v1/ack", phone, { id: tab?.id });
    expect(await pending(phone)).toEqual([]);
    expect(await pending(android)).toMatchObject([{ url }]);
    expect(await pending(browser)).toEqual([]);
  } finally {
    await Promise.all([instance.dispose(), other.dispose()]);
  }
});

it("pairs with a setup code and sends only encrypted previews through an opt-in relay", async () => {
  const instance = createRuntime("", true);
  const origin = "https://private.example.org";
  const post = (path: string, body: unknown, token = "") =>
    instance.dispatchFetch(origin + path, {
      method: "POST",
      headers: { origin, authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const proof = hash(randomUUID());
  const pair = async (platform: string) => {
    const response = await post("/api/pair", {
      accessCode: setupCode,
      platform,
      challenge: hash(proof),
    });
    const { redirect } = Schema.decodeUnknownSync(Schema.Struct({ redirect: Schema.String }))(
      await response.json(),
    );
    const url = new URL(redirect);
    const input = {
      name: platform,
      verifier: proof,
      code: url.hash.slice(1) || url.searchParams.get("code"),
    };
    const exchange = await post("/api/exchange", input);
    const { token } = Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String }))(
      await exchange.json(),
    );
    expect((await post("/api/exchange", input)).status).toBe(400);
    return token;
  };
  try {
    await migrate(instance);
    const start = await instance.dispatchFetch(origin + "/login/?challenge=xyz", {
      redirect: "manual",
    });
    expect(start.headers.get("location")).toBe(origin + "/pair/?challenge=xyz");
    expect(
      (
        await post("/api/pair", {
          accessCode: "a".repeat(32),
          platform: "ios",
          challenge: hash(proof),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post("/api/review", {
          accessCode: appleReview,
          platform: "ios",
          challenge: hash(proof),
        })
      ).status,
    ).toBe(400);
    const wrongOrigin = await instance.dispatchFetch(origin + "/api/pair", {
      method: "POST",
      headers: { origin: "https://another.example.org", "content-type": "application/json" },
      body: JSON.stringify({ accessCode: setupCode, platform: "browser", challenge: hash(proof) }),
    });
    expect(wrongOrigin.status).toBe(400);
    expect(
      (
        await call("/api/pair", "", {
          accessCode: setupCode,
          platform: "browser",
          challenge: hash(proof),
        })
      ).status,
    ).toBe(400);
    const sender = await pair("browser");
    const phone = await pair("ios");
    const android = await pair("android");
    const key = crypto.getRandomValues(new Uint8Array(32));
    const previewKey = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]);
    const url = "https://private.example.org/super-secret";
    const title = "🍎 Private title";
    const register = async (token: string, platform: string, address: string) => {
      const response = await call("/api/relay/register", "", { platform, token: address });
      expect(response.status).toBe(200);
      const { handle } = Schema.decodeUnknownSync(Schema.Struct({ handle: Schema.String }))(
        await response.json(),
      );
      expect(handle).not.toContain(address);
      const registration = { handle, key: Buffer.from(key).toString("base64") };
      expect((await post("/v1/relay", { registration }, token)).status).toBe(200);
      return handle;
    };
    const handles = [
      await register(phone, "ios", "a".repeat(64)),
      await register(android, "android", "b".repeat(128)),
    ];
    const profile = await instance.dispatchFetch(origin + "/v1/profile", {
      headers: { authorization: "Bearer " + sender },
    });
    const visible = await profile.text();
    expect(visible).not.toContain(Buffer.from(key).toString("base64"));
    for (const handle of handles) expect(visible).not.toContain(handle);
    expect((await post("/v1/relay", { registration: null }, sender)).status).toBe(400);
    expect(
      (await post("/api/relay/register", { platform: "ios", token: "a".repeat(64) })).status,
    ).toBe(404);
    expect(await (await post("/v1/send", { url, title }, sender)).json()).toEqual({
      accepted: 2,
      failed: 0,
    });
    await vi.waitFor(() => expect(previews).toHaveLength(2));
    for (const raw of previews) {
      const packet = Schema.decodeUnknownSync(
        Schema.Struct({ handle: Schema.String, sealed: Schema.String }),
      )(JSON.parse(raw));
      expect(Object.keys(JSON.parse(raw)).sort()).toEqual(["handle", "sealed"]);
      expect(raw).not.toContain(url);
      expect(raw).not.toContain(title);
      expect(raw).not.toContain(Buffer.from(key).toString("base64"));
      const combined = Buffer.from(packet.sealed, "base64");
      expect(combined.length).toBe(1052);
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: combined.subarray(0, 12) },
        previewKey,
        combined.subarray(12),
      );
      const preview = Schema.decodeUnknownSync(
        Schema.Struct({ id: Schema.String, title: Schema.String }),
      )(JSON.parse(new TextDecoder().decode(plain)));
      expect(preview.title).toBe(title);
      const ios = packet.handle === handles[0];
      expect(
        await (await post("/v1/received", { id: preview.id }, ios ? phone : android)).json(),
      ).toMatchObject({ url, title });
      expect(
        await (await post("/v1/received", { id: preview.id }, ios ? android : phone)).json(),
      ).toBeNull();
      expect(
        (await call("/api/relay/send", "", { ...packet, handle: "x" + packet.handle.slice(1) }))
          .status,
      ).toBe(400);
      expect((await call("/api/relay/send", "", packet)).status).toBe(204);
      const delivered = notifications.at(-1);
      if (ios)
        expect(delivered).toEqual({
          aps: {
            alert: { title: "OpenTab", body: "You received a tab" },
            sound: "default",
            "mutable-content": 1,
          },
          sealed: packet.sealed,
        });
      else expect(delivered).toMatchObject({ message: { data: { sealed: packet.sealed } } });
      expect(JSON.stringify(delivered)).not.toContain(url);
      expect(JSON.stringify(delivered)).not.toContain(title);
    }
    // Upgrade a private registration without sending its token or a decryption key to the Worker.
    const hybrid = xwing.keygen();
    const publicKey = Buffer.from(hybrid.publicKey).toString("base64");
    const handle = handles[0];
    expect((await post("/v1/alerts", { token: "a".repeat(64), publicKey }, phone)).status).toBe(
      400,
    );
    expect((await post("/v1/alerts", { handle, publicKey }, phone)).status).toBe(200);
    const registration = { handle, key: Buffer.from(key).toString("base64") };
    expect((await post("/v1/relay", { registration }, phone)).status).toBe(400);
    expect((await post("/v1/relay", { registration: null }, android)).status).toBe(200);
    await post("/v1/send", { url }, sender);
    await vi.waitFor(() => expect(previews).toHaveLength(3));
    const raw = previews.at(-1) ?? "";
    const packet = Schema.decodeUnknownSync(
      Schema.Struct({ handle: Schema.String, sealed: Schema.String }),
    )(JSON.parse(raw));
    expect(packet.handle).toBe(handle);
    expect(raw).not.toContain(publicKey);
    expect(raw).not.toContain("private.example.org");
    const preview = await openHybrid(packet.sealed, hybrid.secretKey);
    expect(preview.title).toBe("private.example.org");
    // The test relay returned 503. The link must still be accessible.
    expect(await (await post("/v1/received", { id: preview.id }, phone)).json()).toMatchObject({
      url,
    });
    expect((await call("/api/relay/send", "", packet)).status).toBe(204);
    expect(notifications.at(-1)).toMatchObject({ sealed: packet.sealed });
    expect((await post("/v1/relay", { registration: null }, phone)).status).toBe(200);
    await post("/v1/send", { url }, sender);
    expect(
      await (
        await instance.dispatchFetch(origin + "/v1/pending", {
          headers: { authorization: "Bearer " + phone },
        })
      ).json(),
    ).toHaveLength(3);
    expect(previews).toHaveLength(3);
  } finally {
    await instance.dispose();
  }
});

it("keeps browsers connected and logs the cause when D1 fails inside the inbox", async () => {
  const db = await runtime.getD1Database("DB");
  const browser = await register("failure", "browser");
  const phone = await register("failure", "ios");
  const id = (await getProfile(phone)).current;
  const socket = await connectBrowser(browser);
  const messages: unknown[] = [];
  socket.addEventListener("message", (event) => messages.push(event.data));
  try {
    await db
      .prepare(
        "CREATE TRIGGER outage BEFORE DELETE ON device WHEN OLD.user_id = 'failure' BEGIN SELECT RAISE(ABORT, 'simulated outage'); END",
      )
      .run();
    logs.length = 0;
    expect((await call("/v1/remove", browser, { id })).status).toBe(503);
    expect((await call("/v1/delete-account", browser, {})).status).toBe(503);
    await vi.waitFor(() =>
      expect(logs.filter((line) => line.includes("simulated outage"))).toHaveLength(2),
    );
    expect(logs.join()).not.toContain(id);
    await db.prepare("DROP TRIGGER outage").run();
    socket.send("ping");
    await vi.waitFor(() => expect(messages).toEqual(["pong"]));
    expect((await call("/v1/send", phone, { url: "https://example.org/" })).status).toBe(200);
    await vi.waitFor(() => expect(messages).toEqual(["pong", "pending"]));
    expect((await call("/v1/remove", browser, { id })).status).toBe(200);
  } finally {
    await db.prepare("DROP TRIGGER IF EXISTS outage").run();
    socket.close();
  }
});

it("logs a schema mismatch without query parameters", async () => {
  const db = await runtime.getD1Database("DB");
  const token = await register("failure", "browser");
  await db.prepare("ALTER TABLE device RENAME COLUMN preview_public_key TO missing").run();
  try {
    logs.length = 0;
    expect((await call("/v1/profile", token)).status).toBe(503);
    await vi.waitFor(() => expect(logs.join()).toContain("no such column"));
    expect(logs.join()).not.toContain(hash(token));
  } finally {
    await db.prepare("ALTER TABLE device RENAME COLUMN missing TO preview_public_key").run();
  }
});

it("deletes expired tabs by alarm and keeps hosted phone tabs for at most 24 hours", async () => {
  const db = await runtime.getD1Database("DB");
  const sender = await register("expiry", "browser");
  const phone = await register("expiry", "ios");
  const [first, second, browser] = await Promise.all(
    ["browser", "browser", "browser"].map((platform) => register("expiry", platform)),
  );
  const publicKey = Buffer.from(xwing.keygen().publicKey).toString("base64");
  expect((await call("/v1/alerts", phone, { token: "a".repeat(64), publicKey })).status).toBe(200);
  const expire = (token: string | undefined, delay: number) =>
    db
      .prepare("UPDATE device SET expires_at = ? WHERE token_hash = ?")
      .bind(Date.now() + delay, hash(token ?? ""))
      .run();
  const storage = await runtime.unsafeGetDurableObjectStorage("", "Inbox", { name: "expiry" });
  const queue = () =>
    storage.exec<{ target: string; expires: number }>("SELECT target, expires FROM queue");
  const phoneId = (await getProfile(phone)).current;
  const browserId = (await getProfile(browser ?? "")).current;
  await Promise.all([expire(first, 3000), expire(second, 5000)]);
  const day = 24 * 60 * 60 * 1000;
  const sent = await call("/v1/send", sender, { url: "https://example.org/" });
  const latest = Date.now() + day;
  expect(await sent.json()).toEqual({ accepted: 4, failed: 0 });
  expect(await queue()).toHaveLength(4);
  await vi.waitFor(async () => expect(await queue()).toHaveLength(2), {
    timeout: 15000,
    interval: 200,
  });
  const expires = new Map((await queue()).map((row) => [row.target, row.expires]));
  expect(expires.get(phoneId)).toBeLessThanOrEqual(latest);
  expect(expires.get(phoneId)).toBeGreaterThan(latest - 60000);
  expect(expires.get(browserId)).toBeGreaterThan(latest);
});

it("limits relay sends per phone across routing handles", async () => {
  const address = { platform: "ios", token: "1".repeat(64) };
  const handles: string[] = [];
  for (let i = 0; i < 2; i++) {
    const response = await call("/api/relay/register", "", address);
    handles.push(
      Schema.decodeUnknownSync(Schema.Struct({ handle: Schema.String }))(await response.json())
        .handle,
    );
  }
  const send = async (handle: string | undefined) =>
    (await call("/api/relay/send", "", { handle, sealed: "A".repeat(1403) + "=" })).status;
  const before = notifications.length;
  // Separate budgets per handle would allow all 60 sends.
  const statuses: number[] = [];
  while (statuses.length < 60 && !statuses.includes(429))
    statuses.push(await send(handles[statuses.length % 2]));
  expect(statuses.at(-1)).toBe(429);
  expect(statuses.slice(0, -1).every((status) => status === 204)).toBe(true);
  expect(notifications.length - before).toBe(statuses.length - 1);
});
