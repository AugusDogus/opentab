import { apiOrigin } from "./server";
import { Effect, Schema } from "effect";
import { createEffectLogic, createEffectActor, setupEffect, join, send } from "@xstate/effect";
import { WebUrl, type Profile } from "@opentab/core/api";
import { browser, finishLogin, openTab, read, session, store, tabPayload } from "./client";

const badge = (text: string) => chrome.action.setBadgeText({ text });
const report = () => badge("!");
const contexts: chrome.contextMenus.ContextType[] = ["all", "action"];
async function menu(profile?: Profile) {
  await browser<void>((done) => chrome.contextMenus.removeAll(done));
  if (!profile) {
    chrome.contextMenus.create({
      id: "login",
      title: "Sign in to OpenTab to share tabs",
      contexts,
      enabled: false,
    });
    return;
  }
  const devices = profile.devices.filter((d) => d.id !== profile.current && d.available);
  chrome.contextMenus.create({ id: "send", title: "Send to your devices", contexts });
  chrome.contextMenus.create({
    id: "all",
    title: "All devices",
    parentId: "send",
    contexts,
    enabled: devices.length > 0,
  });
  for (const device of devices)
    chrome.contextMenus.create({ id: device.id, title: device.name, parentId: "send", contexts });
}

type Session = NonNullable<Awaited<ReturnType<typeof session>>>;
async function drain({ api, token }: Session, signal: AbortSignal) {
  while (!signal.aborted) {
    const tabs = await Effect.runPromise(api.pending(), { signal });
    if (!tabs.length) return;
    for (const tab of tabs) {
      const saved = await browser<Record<string, unknown>>((done) =>
        chrome.storage.local.get(["token", "opened"], done),
      );
      if (signal.aborted || saved.token !== token) return;
      // Keep a receipt across reconnects if opening worked but acknowledgement failed.
      if (saved.opened !== tab.id) {
        await openTab(tab.url);
        await store({ opened: tab.id });
      }
      await Effect.runPromise(api.ack({ payload: { id: tab.id } }), { signal });
    }
  }
}

const alarm = "inbox";
let lastContact = Date.now();

async function connect(signal: AbortSignal) {
  // The alarm wakes a stopped worker. Healthy connections never poll the inbox.
  if (typeof (await read("token")) === "string" && !(await chrome.alarms.get(alarm))) {
    await chrome.alarms.create(alarm, { periodInMinutes: 1 });
  }
  const active = await session();
  if (signal.aborted) return;
  await menu(active?.profile);
  if (signal.aborted) return;
  if (!active) {
    await chrome.alarms.clear(alarm);
    return;
  }
  const url = new URL("/v1/live", apiOrigin(active.server));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  await new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(url, ["opentab", active.token]);
    const close = () => socket.close();
    signal.addEventListener("abort", close, { once: true });
    let work = Promise.resolve();
    const wake = () => {
      work = work.then(() => drain(active, signal)).catch(() => socket.close());
    };
    // Chromium 116+ resets the 30s service worker idle timer on WebSocket traffic.
    const heartbeat = setInterval(() => {
      if (Date.now() - lastContact > 35_000) socket.close();
      else if (socket.readyState === WebSocket.OPEN) socket.send("ping");
    }, 20_000);
    socket.onopen = () => {
      lastContact = Date.now();
      badge("");
      wake();
    };
    socket.onmessage = ({ data }) => {
      lastContact = Date.now();
      if (data === "pending") wake();
    };
    socket.onclose = () => {
      clearInterval(heartbeat);
      signal.removeEventListener("abort", close);
      if (signal.aborted) resolve();
      else reject(new Error("Inbox disconnected"));
    };
  });
}

const lifecycle = setupEffect({
  actors: { connect: createEffectLogic(Effect.tryPromise(connect)) },
}).createMachine({
  initial: "connecting",
  on: { REFRESH: { target: ".connecting", reenter: true } },
  states: {
    connecting: {
      invoke: { src: "connect", onDone: { target: "signedOut" }, onError: { target: "retry" } },
    },
    retry: { after: { 5000: { target: "connecting" } } },
    signedOut: {},
  },
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!Schema.is(WebUrl)(tab?.url)) return report();
  const url = tab.url;
  const target = info.menuItemId === "all" ? undefined : String(info.menuItemId);
  void session()
    .then(async (active) => {
      if (!active) return report();
      const result = await Effect.runPromise(
        active.api.send({ payload: tabPayload(url, tab.title, target) }),
      );
      badge(result.failed ? "!" : "✓");
    })
    .catch(report);
});
chrome.tabs.onUpdated.addListener((id, change) => {
  if (change.url?.includes("/auth/success/#") && /^https?:\/\//.test(change.url)) {
    void finishLogin(new URL(change.url))
      .then((connected) => {
        if (connected) chrome.tabs.remove(id);
      })
      .catch(report);
  }
});

// Register event handlers synchronously so Chromium can dispatch the event that woke us.
let refresh: (() => void) | undefined;
chrome.storage.onChanged.addListener((changes) => {
  if (changes.token || changes.server) refresh?.();
});
chrome.runtime.onMessage.addListener((message: unknown) => {
  if (message === "refresh")
    void session()
      .then((s) => menu(s?.profile))
      .catch(report);
});
function recover() {
  if (Date.now() - lastContact > 45_000) refresh?.();
}
chrome.runtime.onStartup.addListener(recover);
chrome.alarms.onAlarm.addListener(({ name }) => {
  if (name === alarm) recover();
});

Effect.runFork(
  Effect.gen(function* () {
    const actor = yield* createEffectActor(lifecycle);
    refresh = () => {
      Effect.runFork(send(actor, { type: "REFRESH" }));
    };
    yield* join(actor);
  }).pipe(Effect.scoped),
);
