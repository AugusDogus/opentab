import { apiOrigin } from "./server";
import { Effect, Schema } from "effect";
import { createEffectLogic, createEffectActor, setupEffect, join, send } from "@xstate/effect";
import { WebUrl, type Profile } from "@opentab/core/api";
import {
  authorized,
  browser,
  finishLogin,
  forget,
  openTab,
  read,
  session,
  store,
  tabPayload,
} from "./client";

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

// Overlapping rebuilds must neither interleave nor replace a newer profile with an older one.
let started = 0;
let applied = 0;
let menus = Promise.resolve();
async function rebuild(signal?: AbortSignal) {
  const order = ++started;
  const active = await session();
  const task = menus.then(async () => {
    if (signal?.aborted || order < applied) return;
    applied = order;
    await menu(active?.profile);
  });
  menus = task.catch(() => {});
  await task;
  return active;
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
let attempts = 0;

async function connect(signal: AbortSignal) {
  attempts++;
  // The alarm wakes a stopped worker. Healthy connections never poll the inbox.
  if (typeof (await read("token")) === "string" && !(await chrome.alarms.get(alarm))) {
    await chrome.alarms.create(alarm, { periodInMinutes: 1 });
  }
  const active = await rebuild(signal);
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
      // The first pong arrives 20s in, so a socket that opens and drops keeps backing off.
      if (data === "pong") attempts = 1;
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
  delays: {
    backoff: () => Math.min(60_000, 2_500 * 2 ** attempts) * (0.75 + Math.random() / 2),
  },
}).createMachine({
  initial: "connecting",
  on: { REFRESH: { target: ".connecting", reenter: true } },
  states: {
    connecting: {
      invoke: { src: "connect", onDone: { target: "signedOut" }, onError: { target: "retry" } },
    },
    retry: { after: { backoff: { target: "connecting" } } },
    signedOut: {},
  },
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  badge("");
  if (!Schema.is(WebUrl)(tab?.url)) return report();
  const url = tab.url;
  const target = info.menuItemId === "all" ? undefined : String(info.menuItemId);
  void authorized()
    .then(async (active) => {
      if (!active) return report();
      const result = await Effect.runPromise(
        active.api.send({ payload: tabPayload(url, tab.title, target) }),
      ).catch((error: unknown) => forget(error, active.token));
      badge(!result || result.failed ? "!" : "✓");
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
  if (changes.token || changes.server) {
    attempts = 0;
    refresh?.();
  }
});
chrome.runtime.onMessage.addListener((message: unknown) => {
  if (message === "refresh") {
    badge("");
    void rebuild().catch(report);
  }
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
