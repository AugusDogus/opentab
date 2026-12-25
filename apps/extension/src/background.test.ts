import { afterEach, beforeEach, expect, it, vi } from "vitest";

const phone = { id: "2", name: "Phone", platform: "ios", available: true };
const tablet = { id: "3", name: "Tablet", platform: "android", available: true };
const profile = (devices = [phone]) => Response.json({ current: "1", name: "Alex", devices });
const storage = new Map<string, unknown>();
const badge = vi.fn();
const openWindow = vi.fn((_: unknown, done: () => void) => done());
const runtime: { lastError?: { message: string } } = {};
let tabError = "";
let items: string[] = [];
let duplicates = 0;
let clicked: (info: unknown, tab: unknown) => void;
let message: (value: unknown) => void;
let changed: (keys: Record<string, unknown>) => void;
let requests: Record<string, () => Response | Promise<Response>>;
let sockets: Socket[] = [];
let connected: (socket: Socket) => void;
class Socket {
  static OPEN = 1;
  readyState = 1;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  send = vi.fn();
  close = vi.fn(() => this.onclose?.());
  constructor() {
    sockets.push(this);
    connected(this);
  }
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  storage.clear();
  storage.set("token", "fake");
  badge.mockClear();
  openWindow.mockClear();
  tabError = "";
  items = [];
  duplicates = 0;
  sockets = [];
  connected = () => {};
  requests = {
    "/v1/profile": () => profile(),
    "/v1/pending": () => Response.json([]),
    "/v1/ack": () => Response.json({ ok: true }),
    "/v1/send": () => Response.json({ accepted: 1, failed: 0 }),
  };
  vi.stubGlobal("OPENTAB_SERVER", "https://test.local");
  vi.stubGlobal("OPENTAB_API", "https://api.test.local");
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const respond = requests[new URL(input).pathname];
    if (!respond) throw new Error("Unexpected request " + input);
    return respond();
  });
  vi.stubGlobal("chrome", {
    runtime: Object.assign(runtime, {
      onStartup: { addListener: vi.fn() },
      onMessage: { addListener: (listener: typeof message) => (message = listener) },
    }),
    action: { setBadgeText: ({ text }: { text: string }) => badge(text) },
    alarms: { get: vi.fn(), create: vi.fn(), clear: vi.fn(), onAlarm: { addListener: vi.fn() } },
    contextMenus: {
      removeAll: (done: () => void) =>
        queueMicrotask(() => {
          items = [];
          queueMicrotask(done);
        }),
      create: ({ id }: { id: string }) => {
        if (items.includes(id)) duplicates++;
        items.push(id);
      },
      onClicked: { addListener: (listener: typeof clicked) => (clicked = listener) },
    },
    storage: {
      onChanged: { addListener: (listener: typeof changed) => (changed = listener) },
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
      onUpdated: { addListener: vi.fn() },
      create: (tab: unknown, done: (value: unknown) => void) => {
        if (tabError) runtime.lastError = { message: tabError };
        done(tab);
        delete runtime.lastError;
      },
    },
    windows: { create: openWindow },
  });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// Effect schedules on setImmediate, which stays real, so let it run before moving the clock.
const advance = async (ms: number) => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  await vi.advanceTimersByTimeAsync(ms);
};
const start = async () => {
  await import("./background");
  await vi.waitFor(() => expect(sockets).toHaveLength(1));
};

it("opens a queued tab in a new window only when the browser has none", async () => {
  let pending = [{ id: "inbox", url: "https://example.org/read", title: null }];
  const ack = vi.fn(() => {
    pending = [];
    return Response.json({ ok: true });
  });
  requests["/v1/pending"] = () => Response.json(pending);
  requests["/v1/ack"] = ack;
  tabError = "Tabs cannot be edited right now (user may be dragging a tab).";
  await start();
  sockets[0]?.onmessage?.({ data: "pending" });
  await vi.waitFor(() => expect(sockets[0]?.close).toHaveBeenCalled());
  expect(openWindow).not.toHaveBeenCalled();
  expect(ack).not.toHaveBeenCalled();
  tabError = "No current window";
  changed({ token: {} });
  await vi.waitFor(() => expect(sockets).toHaveLength(2));
  sockets[1]?.onmessage?.({ data: "pending" });
  await vi.waitFor(() => expect(ack).toHaveBeenCalledOnce());
  expect(openWindow).toHaveBeenCalledExactlyOnceWith(
    { url: "https://example.org/read" },
    expect.any(Function),
  );
  expect(sockets[1]?.close).not.toHaveBeenCalled();
});

it("clears the last badge before each send and when the popup opens", async () => {
  await start();
  clicked({ menuItemId: "all" }, { url: "chrome://settings" });
  expect(badge.mock.calls.flat()).toEqual(["", "!"]);
  message("refresh");
  expect(badge).toHaveBeenLastCalledWith("");
  badge.mockClear();
  const tab = { url: "https://example.org/", title: "Example" };
  for (const sends of [1, 2]) {
    clicked({ menuItemId: "all" }, tab);
    await vi.waitFor(() => expect(badge).toHaveBeenCalledTimes(sends * 2));
  }
  expect(badge.mock.calls.flat()).toEqual(["", "✓", "", "✓"]);
});

it("keeps the newest context menu when profile responses overlap", async () => {
  await start();
  let release: (response: Response) => void = () => {};
  requests["/v1/profile"] = () => new Promise((resolve) => (release = resolve));
  message("refresh");
  await vi.advanceTimersByTimeAsync(10);
  requests["/v1/profile"] = () => profile([tablet]);
  message("refresh");
  await vi.waitFor(() => expect(items).toEqual(["send", "all", "3"]));
  release(profile([phone, tablet]));
  await vi.advanceTimersByTimeAsync(10);
  expect(items).toEqual(["send", "all", "3"]);
  message("refresh");
  message("refresh");
  await vi.advanceTimersByTimeAsync(10);
  expect(items).toEqual(["send", "all", "3"]);
  expect(duplicates).toBe(0);
});

it("backs off while sockets drop, and reconnects at once when the token changes", async () => {
  connected = (socket) =>
    queueMicrotask(() => {
      socket.onopen?.();
      socket.onclose?.();
    });
  await start();
  await advance(5_000);
  await vi.waitFor(() => expect(sockets).toHaveLength(2));
  for (let second = 0; second < 600; second++) await advance(1_000);
  expect(sockets.length).toBeGreaterThan(8);
  expect(sockets.length).toBeLessThan(20);
  connected = () => {};
  const before = sockets.length;
  changed({ token: {} });
  await vi.waitFor(() => expect(sockets).toHaveLength(before + 1));
  sockets.at(-1)?.onmessage?.({ data: "pong" });
  sockets.at(-1)?.onclose?.();
  await advance(4_000);
  expect(sockets).toHaveLength(before + 1);
  await advance(1_000);
  await vi.waitFor(() => expect(sockets).toHaveLength(before + 2));
});
