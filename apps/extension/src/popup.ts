import { Effect, Layer, Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { Problem, Profile, Unavailable, WebUrl } from "@opentab/core/api";
import {
  authorized,
  browser,
  connection,
  forget,
  session,
  signIn,
  store,
  tabPayload,
} from "./client";
import { defaultServer } from "./server";
import "./popup.css";

const Action = UiSchema.TaggedEnum({
  Refresh: {},
  Login: { provider: Schema.String },
  Send: { target: Schema.optional(Schema.String) },
  Remove: { id: Schema.String, name: Schema.String },
  Delete: {},
});
const Page = UiSchema.TaggedEnum({
  Loading: {},
  SignedOut: { review: Schema.Boolean, server: Schema.String },
  Failed: {},
  Connected: {
    profile: Profile,
    title: Schema.String,
    host: Schema.String,
    managing: Schema.Boolean,
    server: Schema.String,
  },
});
const Model = Schema.Struct({ page: Page, status: Schema.String });
const Message = UiSchema.TaggedEnum({
  ToggleAccount: {},
  Run: { action: Action },
  Loaded: { model: Model },
  Status: { text: Schema.String },
});
const result = (page: typeof Page.Type, status = "") => Message.Loaded({ model: { page, status } });
const updateMenu = () => chrome.runtime.sendMessage("refresh");

async function execute(action: typeof Action.Type): Promise<typeof Message.Type> {
  if (action._tag === "Login") {
    await signIn(action.provider);
    return Message.Status({ text: "Complete sign-in in your browser." });
  }
  const saved = await connection();
  const { server } = saved;
  const query = browser<chrome.tabs.Tab[]>((done) =>
    chrome.tabs.query({ active: true, currentWindow: true }, done),
  );
  const signedOut = (tab?: chrome.tabs.Tab) =>
    result(
      Page.SignedOut({
        server,
        review: server === defaultServer && tab?.url === server + "/review/",
      }),
    );
  if (action._tag === "Send") {
    const [active, [tab]] = await Promise.all([authorized(saved), query]);
    if (!active) return signedOut(tab);
    if (!tab || !Schema.is(WebUrl)(tab.url))
      return Message.Status({ text: "Open a web page first." });
    const sent = await Effect.runPromise(
      active.api.send({ payload: tabPayload(tab.url, tab.title, action.target) }),
    ).catch((error: unknown) => forget(error, active.token));
    if (!sent) return signedOut(tab);
    const { accepted, failed } = sent;
    return Message.Status({
      text:
        `Sent to ${accepted} device${accepted === 1 ? "" : "s"}.` +
        (failed ? ` ${failed} unavailable.` : ""),
    });
  }
  const [active, [tab]] = await Promise.all([session(saved), query]);
  if (!active) return signedOut(tab);
  const { api, profile } = active;
  if (action._tag === "Delete" || action._tag === "Remove") {
    const question =
      action._tag === "Delete"
        ? "Permanently delete your account, devices and queued tabs?"
        : `Sign out ${action.name}?`;
    if (!confirm(question)) return Message.Status({ text: "" });
    if (action._tag === "Delete") await Effect.runPromise(api.deleteAccount());
    else await Effect.runPromise(api.remove({ payload: { id: action.id } }));
    if (action._tag === "Delete" || action.id === profile.current) {
      await store({ token: null });
    }
    return execute(Action.Refresh());
  }
  updateMenu();
  return result(
    Page.Connected({
      profile,
      title: tab?.title ?? "Current tab",
      host: Schema.is(WebUrl)(tab?.url) ? new URL(tab.url).host : "",
      managing: false,
      server,
    }),
  );
}

const Run = Command.make("Run", { args: { action: Action } }, ({ action }) =>
  Effect.tryPromise({
    try: () => execute(action),
    catch: (error) => error,
  }).pipe(
    Effect.catch((error) => {
      const text =
        Schema.is(Problem)(error) || Schema.is(Unavailable)(error)
          ? error.message
          : "Could not reach OpenTab. Try again.";
      return Effect.succeed(
        action._tag === "Refresh" ? result(Page.Failed(), text) : Message.Status({ text }),
      );
    }),
  ),
);

const Popup = Html.component({ name: "Popup", model: Model, message: Message }).make({
  init: ($) =>
    $.set({ page: Page.Loading(), status: "" }).run(Run.make({ action: Action.Refresh() })),
  update: ($, message) =>
    Message.match(message, {
      ToggleAccount: () => {
        const { page } = $.model;
        return $.set({
          status: "",
          page: page._tag === "Connected" ? { ...page, managing: !page.managing } : page,
        });
      },
      Run: ({ action }) => $.set({ ...$.model, status: "" }).run(Run.make({ action })),
      Loaded: ({ model }) => $.set(model),
      Status: ({ text }) => $.set({ ...$.model, status: text }),
    }),
  view: (h, { page, status }) => {
    const busy = h.isRunning(Run);
    const icon = (name: string) => h.span.class("icon " + name).attr("aria-hidden", "true");
    const button = (action: typeof Action.Type, disabled = false) =>
      h.button.disabled(busy || disabled).on("click", Message.Run({ action }));
    const settings = (label: string) =>
      h.a.class("server").attr("href", "settings.html").attr("target", "_blank").children(label);
    const account = page._tag === "Connected" ? page : null;
    return h.div.children(
      h.header.children(
        h.img.attr("src", "icon.png").attr("alt", ""),
        h.span.children("OpenTab"),
        account
          ? h.button
              .class("avatar")
              .attr("aria-label", account.managing ? "Back to sharing" : "Account and devices")
              .attr("title", account.managing ? "Back to sharing" : account.profile.name)
              .disabled(busy)
              .on("click", Message.ToggleAccount())
              .children(
                account.managing
                  ? "×"
                  : account.profile.name
                      .trim()
                      .split(/\s+/)
                      .slice(0, 2)
                      .map((part) => Array.from(part)[0])
                      .join("")
                      .toUpperCase() || "?",
              )
          : null,
      ),
      h.section.children(
        Page.match(page, {
          Loading: () =>
            h.div.class("spinner").attr("role", "status").attr("aria-label", "Checking devices"),
          Failed: () =>
            h.div.children(
              button(Action.Refresh()).class("primary").children("Try again"),
              settings("Server settings"),
            ),
          SignedOut: ({ review, server }) =>
            h.div.class("login").children(
              h.h1.children("Share your tabs"),
              h.p.children("Use the same account on your phone and in this browser."),
              review
                ? button(Action.Login({ provider: "review" }))
                    .class("provider")
                    .children("Enter access code")
                : null,
              ...(server === defaultServer ? ["Google", "Apple", "GitHub"] : ["GitHub"]).map(
                (name, i) =>
                  button(Action.Login({ provider: name.toLowerCase() }))
                    .class(i === 0 ? "primary" : "provider")
                    .children(
                      server === defaultServer ? icon(name.toLowerCase()) : icon("phone"),
                      server === defaultServer ? "Continue with " + name : "Connect device",
                    ),
              ),
              settings(server === defaultServer ? "Use your own server" : new URL(server).host),
            ),
          Connected: ({ profile, title, host, managing, server }) => {
            const others = profile.devices.filter((device) => device.id !== profile.current);
            return h.div.children(
              managing
                ? h.h1.class("name").children(profile.name)
                : h.div.children(
                    h.div
                      .class("tab")
                      .children(
                        icon("globe"),
                        h.div.children(
                          h.h1
                            .attr("title", host ? title : "")
                            .children(host ? title || host : "Open a web page to share it."),
                          host ? h.small.children(host) : null,
                        ),
                      ),
                    others.some((device) => device.available)
                      ? button(Action.Send({}), !host)
                          .class("primary")
                          .children(icon("plane"), "Send to all devices")
                      : null,
                  ),
              h.div
                .class("heading")
                .children(
                  h.h2.children(
                    managing
                      ? "Manage devices"
                      : others.length
                        ? "Send to"
                        : "Connect a second device",
                  ),
                  button(Action.Refresh())
                    .class("refresh")
                    .attr("aria-label", "Refresh devices")
                    .attr("title", "Refresh devices")
                    .children(icon("refresh")),
                ),
              managing ? settings(new URL(server).host) : null,
              ...others.map((device) => {
                const kind =
                  device.platform === "browser"
                    ? "laptop"
                    : /^ipad/i.test(device.name)
                      ? "tablet"
                      : "phone";
                const label = h.span
                  .class("label")
                  .children(
                    h.strong.children(device.name),
                    h.small
                      .class(device.available ? "ready" : "")
                      .children(device.available ? "Ready to receive" : "Notifications off"),
                  );
                const badge = h.span.class("badge " + device.platform).children(icon(kind));
                return managing
                  ? h.div.class("device").children(
                      badge,
                      label,
                      button(Action.Remove({ id: device.id, name: device.name }))
                        .class("remove")
                        .attr("aria-label", "Sign out " + device.name)
                        .children("Sign out"),
                    )
                  : button(Action.Send({ target: device.id }), !host || !device.available)
                      .class("device")
                      .attr(
                        "aria-label",
                        "Send to " + device.name + (device.available ? "" : ", notifications off"),
                      )
                      .children(badge, label, device.available && host ? icon("arrow") : null);
              }),
              !others.length
                ? h.p.children(
                    "Sign in to OpenTab on another device with the same account, then refresh this list.",
                  )
                : !managing && !others.some((device) => device.available)
                  ? h.p.children(
                      "Turn on notifications on your other device, then refresh this list.",
                    )
                  : null,
              managing
                ? h.footer.children(
                    button(Action.Remove({ id: profile.current, name: "this browser" })).children(
                      "Sign out of this browser",
                    ),
                    button(Action.Delete()).class("remove").children("Delete account"),
                  )
                : null,
            );
          },
        }),
        h.div.attr("role", "status").children(status),
      ),
    );
  },
});
const root = document.querySelector("main");
if (root) Effect.runFork(Layer.launch(BrowserHost.mount(Popup, {}, root)));
