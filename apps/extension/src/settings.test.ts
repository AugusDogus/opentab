// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";

const defaults = "https://test.local";
const custom = "https://private.example.org";
const storage = new Map<string, unknown>();
const calls: string[] = [];
const remove = vi.fn(async () => true);
let had = false;
let allowed = true;

beforeEach(() => {
  vi.resetModules();
  storage.clear();
  calls.length = 0;
  remove.mockClear();
  had = false;
  allowed = true;
  vi.stubGlobal("OPENTAB_SERVER", defaults);
  vi.stubGlobal("OPENTAB_API", defaults);
  vi.stubGlobal("confirm", () => {
    calls.push("confirm");
    return false;
  });
  vi.stubGlobal("chrome", {
    runtime: {},
    permissions: {
      contains: async () => had,
      request: async () => {
        calls.push("request");
        return allowed;
      },
      remove,
    },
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
  document.body.innerHTML = `<form><input /><button class="primary" disabled></button>
    <button class="provider" type="button"></button></form><div role="status"></div>`;
});

const save = async (server: string) => {
  await import("./settings");
  const input = document.querySelector("input");
  const submit = document.querySelector<HTMLButtonElement>(".primary");
  if (!input || !submit) throw new Error("Missing settings form");
  input.value = server;
  document.querySelector("form")?.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => expect(submit.disabled).toBe(false));
};

it("requests host access before confirming, and undoes only a new grant when declined", async () => {
  storage.set("token", "fake");
  await save(custom);
  expect(calls).toEqual(["request", "confirm"]);
  expect(remove).toHaveBeenCalledExactlyOnceWith({ origins: [custom + "/*"] });
  had = true;
  await save(custom);
  expect(remove).toHaveBeenCalledOnce();
  expect(Object.fromEntries(storage)).toEqual({ token: "fake" });
});

it("keeps access to the current host when declining another port on it", async () => {
  storage.set("server", custom).set("token", "fake").set("tokenServer", custom);
  await save(custom + ":8443");
  expect(calls).toEqual(["request", "confirm"]);
  expect(remove).not.toHaveBeenCalled();
});

it("restores revoked access to the selected server without signing out", async () => {
  storage.set("server", custom).set("token", "fake").set("tokenServer", custom);
  const before = Object.fromEntries(storage);
  allowed = false;
  await save(custom);
  expect(document.querySelector('[role="status"]')?.textContent).toContain("Allow access");
  allowed = true;
  await save(custom);
  expect(calls).toEqual(["request", "request"]);
  expect(document.querySelector('[role="status"]')?.textContent).toContain("restored");
  expect(Object.fromEntries(storage)).toEqual(before);
});
