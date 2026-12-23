import { beforeEach, expect, it, vi } from "vitest";

const defaults = "https://opentab.sh";
const custom = "https://private.example.org:8443";
const storage = new Map<string, unknown>();
const create = vi.fn((_tab: unknown, done: (tab: unknown) => void) => done({}));
const fetcher = vi.fn<typeof fetch>();

beforeEach(() => {
  storage.clear();
  fetcher.mockReset();
  vi.stubGlobal("OPENTAB_SERVER", defaults);
  vi.stubGlobal("OPENTAB_API", "https://api.test.local");
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("chrome", {
    runtime: {},
    tabs: { create },
    storage: {
      local: {
        get: (keys: string[], done: (value: unknown) => void) =>
          done(Object.fromEntries(keys.map((key) => [key, storage.get(key)]))),
        set: (values: Record<string, unknown>, done: () => void) => {
          for (const [key, value] of Object.entries(values)) storage.set(key, value);
          done();
        },
      },
    },
  });
});

it("only allows HTTPS origins for custom servers", async () => {
  const { parseServer } = await import("./server");
  expect(parseServer(" https://PRIVATE.example.org:8443/ ")).toBe(custom);
  for (const value of [
    "http://test",
    "https://a@b",
    "https://a/b",
    "https://a?a",
    "https://a#b",
    "https://*.example.org",
    "https://a\\b",
    "javascript:alert(1)",
    "https://invalid:65536",
  ]) {
    expect(parseServer(value)).toBeNull();
  }
});

it("binds login, exchange and authenticated traffic to one server and forgets old credentials", async () => {
  const { changeServer, connection, finishLogin, session, signIn } = await import("./client");
  const { apiOrigin } = await import("./server");
  storage.set("token", "legacy");
  expect((await connection()).token).toBe("legacy");
  await changeServer(custom);
  expect(await session()).toBeNull();
  await signIn("github");
  expect(create.mock.calls.at(-1)?.[0]).toMatchObject({
    url: expect.stringContaining(custom + "/login/?"),
  });
  const callback = new URL(custom + "/auth/success/#code");
  expect(await finishLogin(new URL(defaults + "/auth/success/#code"))).toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
  fetcher.mockResolvedValueOnce(Response.json({ token: "private" }));
  expect(await finishLogin(callback)).toBe(true);
  expect(fetcher).toHaveBeenCalledWith(
    custom + "/api/exchange",
    expect.objectContaining({ redirect: "error" }),
  );
  fetcher.mockResolvedValueOnce(Response.json({ name: "Me", current: "id", devices: [] }));
  const active = await session();
  expect(active?.server).toBe(custom);
  expect(apiOrigin(custom)).toBe(custom);
  const [url, init] = fetcher.mock.calls.at(-1) ?? [];
  expect(String(url)).toBe(custom + "/v1/profile");
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer private");
  expect(init?.redirect).toBe("error");
  await changeServer(defaults);
  expect(await session()).toBeNull();
  expect(apiOrigin(defaults)).toBe("https://api.test.local");
  await signIn("github");
  await changeServer(custom);
  expect(await finishLogin(callback)).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(2);
});
