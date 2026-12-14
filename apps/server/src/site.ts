import { bindTheme } from "./theme";
import "./site.css";

const repo = "https://github.com/AugusDogus/opentab";
document.body.insertAdjacentHTML(
  "afterbegin",
  `<header><a href="/"><img width="34" height="34" src="/icon.png" alt="">opentab</a><a href="${repo}">GitHub ↗</a></header>`,
);
document.body.insertAdjacentHTML(
  "beforeend",
  `<footer><a href="/terms/">Terms</a><a href="/privacy/">Privacy</a><label>Theme <select><option>System</option><option>Light</option><option>Dark</option></select></label></footer>`,
);
bindTheme();
