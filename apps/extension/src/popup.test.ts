// @vitest-environment jsdom
import { expect, it, vi } from "vitest";

it("shows sign-in when a send finds the session expired", async () => {
  const storage = new Map<string, unknown>([["token", "fake"]]);
  vi.stubGlobal("OPENTAB_SERVER", "https://test.local");
  vi.stubGlobal("OPENTAB_API", "https://api.test.local");
  vi.stubGlobal("chrome", {
    runtime: { sendMessage: vi.fn() },
    storage: {
      local: {
        get: (key: string | string[], done: (value: unknown) => void) =>
          done(Object.fromEntries([key].flat().map((name) => [name, storage.get(name)]))),
        set: (values: Record<string, unknown>, done: () => void) => {
          for (const [key, value] of Object.entries(values)) storage.set(key, value);
          done();
        },
      },
    },
    tabs: {
      query: (_: unknown, done: (value: unknown) => void) =>
        done([{ title: "Example", url: "https://example.org/" }]),
    },
  });
  vi.stubGlobal("fetch", async (input: string | URL) =>
    new URL(input).pathname === "/v1/profile"
      ? Response.json({
          current: "1",
          name: "Alex",
          devices: [{ id: "2", name: "Phone", platform: "ios", available: true }],
        })
      : Response.json({ _tag: "SignedOut", message: "Sign in again." }, { status: 401 }),
  );
  document.body.innerHTML = "<main></main>";
  await import("./popup");
  await vi.waitFor(() => expect(document.body.textContent).toContain("Phone"));
  document.querySelector<HTMLButtonElement>("button.primary")?.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Share your tabs"));
  expect(storage.get("token")).toBeNull();
});
