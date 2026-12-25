import { Effect, Schema } from "effect";
import { HttpApiClient } from "effect/http-api";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { Api, SignedOut } from "@opentab/core/api";
import { apiOrigin, defaultServer, parseServer } from "./server";

export function browser<A>(start: (done: (value: A) => void) => void): Promise<A> {
  return new Promise((resolve, reject) =>
    start((value) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(value);
    }),
  );
}
export const store = (items: Record<string, unknown>) =>
  browser<void>((done) => chrome.storage.local.set(items, done));
export const read = async (key: string) => {
  const values = await browser<Record<string, unknown>>((done) =>
    chrome.storage.local.get(key, done),
  );
  return values[key];
};

// Read the session and its origin together, including on service worker restart.
export async function connection() {
  const saved = await browser<Record<string, unknown>>((done) =>
    chrome.storage.local.get(["server", "token", "tokenServer", "verifier", "loginServer"], done),
  );
  const server = typeof saved.server === "string" ? parseServer(saved.server) : defaultServer;
  if (!server) throw new Error("Set a valid HTTPS server in OpenTab settings.");
  return {
    server,
    token:
      (saved.tokenServer ?? defaultServer) === server && typeof saved.token === "string"
        ? saved.token
        : null,
    verifier:
      saved.loginServer === server && typeof saved.verifier === "string" ? saved.verifier : null,
  };
}

export async function changeServer(server: string) {
  if (parseServer(server) !== server) throw new Error("Enter an HTTPS server address.");
  await store({
    server,
    token: null,
    tokenServer: null,
    verifier: null,
    loginServer: null,
    opened: null,
  });
}

const client = (token: string, server: string) =>
  Effect.runPromise(
    HttpApiClient.make(Api, {
      baseUrl: apiOrigin(server),
      transformClient: (client) =>
        client.pipe(
          HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
          HttpClient.transformResponse(
            Effect.provideService(FetchHttpClient.RequestInit, {
              redirect: "error",
              credentials: "omit",
            }),
          ),
        ),
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.map((api) => api.tabs),
    ),
  );

export function tabPayload(url: string, title?: string, target?: string) {
  return { url, ...(title ? { title } : {}), ...(target ? { target } : {}) };
}

type Saved = Awaited<ReturnType<typeof connection>>;
export async function authorized(saved?: Saved) {
  const { token, server } = saved ?? (await connection());
  return token === null ? null : { token, server, api: await client(token, server) };
}

export async function forget(error: unknown, token: string) {
  if (!Schema.is(SignedOut)(error)) throw error;
  if ((await read("token")) === token) await store({ token: null });
  return null;
}

export async function session(saved?: Saved) {
  const active = await authorized(saved);
  if (!active) return null;
  try {
    return { ...active, profile: await Effect.runPromise(active.api.profile()) };
  } catch (error) {
    return forget(error, active.token);
  }
}

export async function openTab(url: string) {
  try {
    await browser<chrome.tabs.Tab>((done) => chrome.tabs.create({ url }, done));
  } catch (error) {
    // The browser can keep running without a window. Other failures are transient.
    if (!(error instanceof Error && error.message.startsWith("No current window"))) throw error;
    await browser<chrome.windows.Window | undefined>((done) =>
      chrome.windows.create({ url }, done),
    );
  }
}

export async function signIn(provider: string) {
  const verifier = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  const { server } = await connection();
  await store({ verifier, loginServer: server });
  const path = provider === "review" ? "/review/?" : "/login/?";
  await openTab(server + path + new URLSearchParams({ provider, platform: "browser", challenge }));
}

export async function finishLogin(callback: URL) {
  const { server, verifier } = await connection();
  if (
    !verifier ||
    callback.origin !== server ||
    callback.pathname !== "/auth/success/" ||
    !callback.hash
  )
    return false;
  const code = callback.hash.slice(1);
  const response = await fetch(apiOrigin(server) + "/api/exchange", {
    method: "POST",
    redirect: "error",
    credentials: "omit",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Browser", verifier, code }),
  });
  const result: unknown = await response.json();
  if (!response.ok || !Schema.is(Schema.Struct({ token: Schema.NonEmptyString }))(result))
    throw new Error("Sign in again from the extension.");
  if ((await connection()).verifier !== verifier) return false;
  await store({ token: result.token, tokenServer: server, verifier: null, loginServer: null });
  return true;
}
