import { Schema } from "effect";
import { Platform } from "@opentab/core/api";
import "./auth-page";
import "./review.css";

const params = new URLSearchParams(location.search);
const platform = params.get("platform");
const challenge = params.get("challenge");
const intro = document.querySelector("section");
const form = document.querySelector("form");
const input = document.querySelector("input");
const button = document.querySelector("form button");
const error = document.querySelector('[role="alert"]');

if (
  intro &&
  form &&
  input &&
  button instanceof HTMLButtonElement &&
  error &&
  Schema.is(Platform)(platform) &&
  challenge &&
  /^[a-f0-9]{64}$/.test(challenge)
) {
  intro.hidden = true;
  form.hidden = false;
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    const accessCode = input.value.trim().toLowerCase();
    const invalid = "Check the access code in the review instructions and try again.";
    if (!/^[a-f0-9]{32}$/.test(accessCode)) {
      error.textContent = invalid;
      return;
    }
    error.textContent = "";
    button.disabled = true;
    try {
      const response = await fetch("/api/review", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "omit",
        body: JSON.stringify({ accessCode, challenge, platform }),
      });
      if (response.status === 400) {
        error.textContent = invalid;
        return;
      }
      const result: unknown = await response.json();
      if (!response.ok || !Schema.is(Schema.Struct({ redirect: Schema.String }))(result)) {
        error.textContent = "OpenTab couldn't connect this device. Please try again.";
        return;
      }
      input.value = "";
      location.replace(result.redirect);
    } catch {
      error.textContent = "Could not reach OpenTab. Check your connection and try again.";
    } finally {
      button.disabled = false;
    }
  };
}
