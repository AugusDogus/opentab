// @vitest-environment jsdom
import { expect, it, vi } from "vitest";

it("connects after sign-in, opens queued tabs once, and sends from the popup", async () => {
  const storage = new Map<string, unknown>();
  const changes = new Set<(keys: Record<string, unknown>) => void>();
  const open = vi.fn((tab: unknown, done: (value: unknown) => void) => done(tab));
  const menus = vi.fn();
  let activeURL = "https://example.org/";
  vi.stubGlobal("OPENTAB_SERVER", "https://test.local");
  vi.stubGlobal("OPENTAB_API", "https://api.test.local");
  vi.stubGlobal("chrome", {
    runtime: {
      onStartup: { addListener: vi.fn() },
      sendMessage: vi.fn(),
      onMessage: { addListener: vi.fn() },
    },
    action: { setBadgeText: vi.fn() },
    alarms: {
      get: vi.fn(),
      create: vi.fn(),
      clear: vi.fn(),
      onAlarm: { addListener: vi.fn() },
    },
    contextMenus: {
      removeAll: (done: () => void) => done(),
      create: menus,
      onClicked: { addListener: vi.fn() },
    },
    storage: {
      onChanged: {
        addListener: (listener: (keys: Record<string, unknown>) => void) => changes.add(listener),
      },
      local: {
        get: (key: string | string[], done: (value: unknown) => void) => {
          const keys = typeof key === "string" ? [key] : key;
          done(Object.fromEntries(keys.map((name) => [name, storage.get(name)])));
        },
        set: (values: Record<string, unknown>, done: () => void) => {
          for (const [key, value] of Object.entries(values)) storage.set(key, value);
          done();
        },
      },
    },
    tabs: {
      onUpdated: { addListener: vi.fn() },
      create: open,
      query: (_: unknown, done: (value: unknown) => void) =>
        done([{ title: "Example", url: activeURL }]),
    },
  });
  const sockets: Socket[] = [];
  class Socket {
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: () => void;
    constructor() {
      sockets.push(this);
    }
    close() {
      this.onclose?.();
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  const sent: unknown[] = [];
  let pendingReads = 0;
  let acknowledged = false;
  let ackAttempts = 0;
  let profileReads = 0;
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) => {
    expect(new URL(input).origin).toBe("https://api.test.local");
    const path = new URL(input).pathname;
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer fake");
    switch (path) {
      case "/v1/profile":
        profileReads++;
        return Response.json({
          current: "1",
          name: "Alex",
          devices: [
            { id: "1", name: "Helium", platform: "browser", available: true },
            { id: "2", name: "Phone", platform: "ios", available: true },
          ],
        });
      case "/v1/pending":
        pendingReads++;
        return Response.json(
          acknowledged ? [] : [{ id: "inbox", url: "https://example.org/read", title: null }],
        );
      case "/v1/ack":
        if (++ackAttempts === 1) throw new Error("Connection lost");
        acknowledged = true;
        return Response.json({ ok: true });
      case "/v1/send":
        sent.push(await new Response(init.body).json());
        return Response.json({ accepted: 1, failed: 0 });
      default:
        throw new Error("Unexpected path " + path);
    }
  });
  await import("./background");
  await vi.waitFor(() =>
    expect(menus).toHaveBeenCalledWith(expect.objectContaining({ id: "login" })),
  );
  storage.set("token", "fake");
  changes.forEach((change) => change({ token: { newValue: "fake" } }));
  await vi.waitFor(() => expect(sockets).toHaveLength(1));
  sockets[0]?.onopen?.();
  await vi.waitFor(() => expect(ackAttempts).toBe(1));
  changes.forEach((change) => change({ token: { newValue: "fake" } }));
  await vi.waitFor(() => expect(sockets).toHaveLength(2));
  sockets[1]?.onopen?.();
  expect(chrome.alarms.create).toHaveBeenCalledWith("inbox", { periodInMinutes: 1 });
  sockets[1]?.onmessage?.({ data: "pending" });
  await vi.waitFor(() => expect(acknowledged).toBe(true));
  expect(open).toHaveBeenCalledExactlyOnceWith(
    { url: "https://example.org/read" },
    expect.any(Function),
  );
  await vi.waitFor(() => expect(pendingReads).toBe(4));
  sockets[1]?.onmessage?.({ data: "pong" });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(pendingReads).toBe(4);
  document.body.innerHTML = "<main></main>";
  await import("./popup");
  await vi.waitFor(() => expect(document.body.textContent).toContain("Phone"));
  expect(document.body.textContent).toContain("example.org");
  const click = (selector: string) => {
    const button = document.querySelector(selector);
    if (!(button instanceof HTMLButtonElement)) throw new Error("Missing button " + selector);
    button.click();
  };
  const reads = profileReads;
  click("button.primary");
  await vi.waitFor(() => expect(document.body.textContent).toContain("Sent to 1 device."));
  expect(sent).toEqual([{ url: "https://example.org/", title: "Example" }]);
  click('button[aria-label="Send to Phone"]');
  await vi.waitFor(() =>
    expect(sent[1]).toEqual({ url: "https://example.org/", title: "Example", target: "2" }),
  );
  await vi.waitFor(() =>
    expect(document.querySelector('button[aria-label="Send to Phone"]')).toHaveProperty(
      "disabled",
      false,
    ),
  );
  expect(profileReads).toBe(reads);
  click('button[aria-label="Account and devices"]');
  await vi.waitFor(() => expect(document.body.textContent).toContain("Delete account"));
  click('button[aria-label="Back to sharing"]');
  await vi.waitFor(() => expect(document.body.textContent).not.toContain("Delete account"));
  activeURL = "https://test.local/review/";
  storage.delete("token");
  changes.forEach((change) => change({ token: { newValue: null } }));
  await vi.waitFor(() =>
    expect(menus).toHaveBeenLastCalledWith(expect.objectContaining({ id: "login" })),
  );
  click("button.primary");
  await vi.waitFor(() => expect(document.body.textContent).toContain("Enter access code"));
  expect(document.body.textContent).toContain("Continue with Google");
  click(".login button");
  await vi.waitFor(() =>
    expect(open).toHaveBeenCalledWith(
      {
        url: expect.stringMatching(
          /^https:\/\/test\.local\/review\/\?provider=review&platform=browser&challenge=[0-9a-f]{64}$/,
        ),
      },
      expect.any(Function),
    ),
  );
});
