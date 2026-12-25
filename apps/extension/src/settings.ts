import { changeServer, connection } from "./client";
import { defaultServer, parseServer } from "./server";
import "./popup.css";

const form = document.querySelector("form");
const input = document.querySelector("input");
const submit = document.querySelector<HTMLButtonElement>(".primary");
const reset = document.querySelector<HTMLButtonElement>(".provider");
const status = document.querySelector('[role="status"]');

if (form && input && submit && reset && status) {
  const current = await connection();
  input.value = current.server;
  submit.disabled = false;
  reset.onclick = () => {
    input.value = defaultServer;
    input.focus();
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    const server = parseServer(input.value);
    if (!server) {
      status.textContent = "Enter an HTTPS origin without a path, credentials, query or fragment.";
      return;
    }
    submit.disabled = true;
    try {
      const { hostname } = new URL(server);
      const origins = [`https://${hostname}/*`];
      let granted = false;
      if (server !== defaultServer) {
        // Request before confirm() because user activation expires while the dialog is open.
        const [had, allowed] = await Promise.all([
          chrome.permissions.contains({ origins }),
          chrome.permissions.request({ origins }),
        ]);
        if (!allowed) {
          status.textContent = "Allow access to this host to connect. Your server has not changed.";
          return;
        }
        granted = !had;
      }
      if (server === current.server) {
        status.textContent = granted
          ? "Access to this server is restored."
          : "This server is already selected.";
        return;
      }
      if (
        current.token &&
        !confirm(
          "Disconnect this browser locally? Sign out in the popup first to also remove it from the old server.",
        )
      ) {
        if (granted && hostname !== new URL(current.server).hostname)
          await chrome.permissions.remove({ origins });
        return;
      }
      const latest = await connection();
      if (latest.server !== current.server || latest.token !== current.token) {
        status.textContent = "The connection changed. Reload this page before switching servers.";
        return;
      }
      await changeServer(server);
      if (
        current.server !== defaultServer &&
        new URL(current.server).hostname !== new URL(server).hostname
      ) {
        await chrome.permissions.remove({
          origins: [`https://${new URL(current.server).hostname}/*`],
        });
      }
      location.reload();
    } catch {
      status.textContent =
        "Could not update server settings. Reload this page to check your connection.";
    } finally {
      submit.disabled = false;
    }
  };
}
