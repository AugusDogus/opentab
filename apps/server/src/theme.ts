import "./theme.css";

export function bindTheme() {
  const select = document.querySelector("select");
  const saved = localStorage.getItem("theme")?.toLowerCase();
  const theme = saved === "light" ? "Light" : saved === "dark" ? "Dark" : "System";
  document.documentElement.dataset.theme = theme.toLowerCase();

  function choose(value: string) {
    localStorage.setItem("theme", value);
    document.documentElement.dataset.theme = value.toLowerCase();
  }

  if (select) {
    select.value = theme;
    select.onchange = () => choose(select.value);
    return;
  }

  const toggle = document.createElement("button");
  toggle.className = "theme";
  toggle.setAttribute("aria-label", "Toggle theme");
  const menu = document.createElement("div");
  menu.className = "themes";
  menu.popover = "auto";
  toggle.popoverTargetElement = menu;
  for (const value of ["Light", "Dark", "System"]) {
    const option = document.createElement("button");
    option.textContent = value;
    option.onclick = () => {
      choose(value);
      menu.hidePopover();
      toggle.focus();
    };
    menu.appendChild(option);
  }
  document.body.appendChild(toggle);
  document.body.appendChild(menu);
}
