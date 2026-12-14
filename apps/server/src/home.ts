import { spring } from "motion-dom";
import "./fonts.css";
import "./home.css";
import { bindTheme } from "./theme";

bindTheme();
const entrance = spring({ keyframes: [0, 1], duration: 1500, bounce: 0.3 });
document.documentElement.style.setProperty("--spring", entrance.toString());
const header = document.querySelector("header");
const menu = document.querySelector<HTMLButtonElement>("nav button");
if (menu) {
  menu.onclick = () => {
    const open = menu.getAttribute("aria-expanded") !== "true";
    menu.setAttribute("aria-expanded", String(open));
    menu.setAttribute("aria-label", open ? "Close Menu" : "Open Menu");
  };
}
const updateHeader = () => header?.classList.toggle("scrolled", scrollY > 50);
updateHeader();
window.addEventListener("scroll", updateHeader);

const video = document.querySelector("video");
if (video) {
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  video.controls = reducedMotion;
  video.autoplay = !reducedMotion;
}
