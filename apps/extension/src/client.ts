import { Effect, Schema } from "effect";
import { HttpApiClient } from "effect/http-api";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { Api, SignedOut } from "@opentab/core/api";

declare const OPENTAB_SERVER: string;
declare const OPENTAB_API: string;
export const server = OPENTAB_SERVER;
export const apiOrigin = OPENTAB_API;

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

export const client = (token: string) =>
  Effect.runPromise(
    HttpApiClient.make(Api, {
      baseUrl: apiOrigin,
      transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.map((api) => api.tabs),
    ),
  );

export function tabPayload(url: string, title?: string, target?: string) {
  return { url, ...(title ? { title } : {}), ...(target ? { target } : {}) };
}

export async function session() {
  const token = await read("token");
  if (typeof token !== "string") return null;
  const api = await client(token);
  try {
    return { token, api, profile: await Effect.runPromise(api.profile()) };
  } catch (error) {
    if (!Schema.is(SignedOut)(error)) throw error;
    if ((await read("token")) === token) await store({ token: null });
    return null;
  }
}

export const openTab = (url: string) =>
  browser<chrome.tabs.Tab>((done) => chrome.tabs.create({ url }, done));

export async function signIn(provider: string) {
  const verifier = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  await store({ verifier });
  const path = provider === "review" ? "/review/?" : "/login/?";
  await openTab(server + path + new URLSearchParams({ provider, platform: "browser", challenge }));
}

export async function finishLogin(code: string) {
  const verifier = await read("verifier");
  if (typeof verifier !== "string") return false;
  const response = await fetch(apiOrigin + "/api/exchange", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Browser", verifier, code }),
  });
  const result: unknown = await response.json();
  if (!response.ok || !Schema.is(Schema.Struct({ token: Schema.NonEmptyString }))(result))
    throw new Error("Sign in again from the extension.");
  await store({ token: result.token, verifier: null });
  return true;
}
