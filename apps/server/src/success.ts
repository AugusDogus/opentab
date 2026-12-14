import "./auth-page";

const countdown = document.querySelector(".countdown");
const seconds = countdown?.querySelector("span");
if (countdown && seconds) {
  let remaining = 3;
  const timer = window.setInterval(() => {
    remaining -= 1;
    if (remaining === 0) {
      clearInterval(timer);
      countdown.remove();
      window.close();
    } else {
      seconds.textContent = String(remaining);
    }
  }, 1000);
}
