import { createAuthClient } from "better-auth/client";
import { Schema } from "effect";
import { Platform } from "@opentab/core/api";
import "./auth-page";

const auth = createAuthClient({ baseURL: location.origin });
const params = new URLSearchParams(location.search);
const platform = params.get("platform");
const provider = params.get("provider");
const challenge = params.get("challenge");
const button = document.querySelector<HTMLButtonElement>("main button");
const status = document.querySelector("p");
const fail = () => {
  if (status)
    status.textContent = "Could not connect this device. Start sign-in again from OpenTab.";
};

async function login() {
  if (
    !button ||
    !status ||
    !Schema.is(Platform)(platform) ||
    !challenge ||
    !/^[a-f0-9]{64}$/.test(challenge) ||
    !Schema.is(Schema.Literals(["apple", "google", "github"]))(provider)
  )
    return fail();
  if (!params.has("confirm")) {
    params.set("confirm", "1");
    const result = await auth.signIn.social({
      provider,
      callbackURL: "/login/?" + params.toString(),
    });
    if (result.error?.code === "PROVIDER_NOT_FOUND") {
      status.textContent =
        "This sign-in option is unavailable. Return to OpenTab and choose another provider.";
    } else if (result.error) fail();
    return;
  }
  const session = await auth.getSession();
  if (!session.data) return fail();
  const { email } = session.data.user;
  status.textContent = `Connect this ${platform === "browser" ? "browser" : platform === "ios" ? "Apple device" : "Android device"} as ${email}? Only continue if you started this sign-in.`;
  button.hidden = false;
  button.onclick = () => {
    button.disabled = true;
    fetch("/api/grant", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challenge, platform }),
    })
      .then(async (response) => {
        if (response.status === 403) {
          status.textContent = `Only the server owner can connect devices. You signed in as ${email}. If this is your server, set OWNER_EMAIL to that address. Otherwise, sign in with the owner's GitHub account.`;
          button.hidden = true;
          return;
        }
        const result: unknown = await response.json();
        if (!response.ok || !Schema.is(Schema.Struct({ redirect: Schema.String }))(result))
          return fail();
        location.replace(result.redirect);
      })
      .catch(fail);
  };
}
void login().catch(fail);
