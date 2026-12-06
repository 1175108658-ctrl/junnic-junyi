const THEME_STORAGE_KEY = "jiji.theme.v2";
const LIGHT_THEME = "theme-light";
const DARK_THEME = "theme-dark";

function readTheme() {
  try {
    return localStorage.getItem(THEME_STORAGE_KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

function writeTheme(theme) {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Theme persistence is optional when storage is unavailable.
  }
}

function updateThemeToggle(button, theme) {
  const isDark = theme === "dark";
  const icon = button.querySelector(".jiji-theme-toggle__icon");
  const symbol = isDark ? "☀" : "☾";
  if (icon && icon.textContent !== symbol) icon.textContent = symbol;
  button.title = isDark ? "切换为澄明昼色" : "切换为玄衡夜色";
  button.setAttribute("aria-label", button.title);
  button.setAttribute("aria-pressed", String(isDark));
}

function applyTheme(shell, theme) {
  // The stable bundle uses theme-light for several structural selectors, so keep it as a compatibility base.
  if (!shell.classList.contains(LIGHT_THEME)) shell.classList.add(LIGHT_THEME);
  if (theme === "dark" && !shell.classList.contains(DARK_THEME)) shell.classList.add(DARK_THEME);
  if (theme !== "dark" && shell.classList.contains(DARK_THEME)) shell.classList.remove(DARK_THEME);
  shell.dataset.jijiTheme = theme;
  document.documentElement.style.colorScheme = theme;
  const toggle = shell.querySelector(".jiji-theme-toggle");
  if (toggle) updateThemeToggle(toggle, theme);
}

function ensureThemeToggle(shell) {
  const actions = shell.querySelector(".topbar-actions");
  if (!actions) return;
  let button = actions.querySelector(".jiji-theme-toggle");
  if (!button) {
    button = document.createElement("button");
    button.type = "button";
    button.className = "jiji-theme-toggle";
    button.innerHTML = '<span class="jiji-theme-toggle__icon" aria-hidden="true"></span>';
    button.addEventListener("click", () => {
      const nextTheme = shell.dataset.jijiTheme === "dark" ? "light" : "dark";
      writeTheme(nextTheme);
      applyTheme(shell, nextTheme);
    });
    actions.insertBefore(button, actions.firstChild);
  }
  updateThemeToggle(button, shell.dataset.jijiTheme || readTheme());
}

function setActiveHeroButton(buttons, activeIndex) {
  buttons.forEach((button, index) => {
    const active = index === activeIndex;
    button.classList.toggle("active", active);
    button.setAttribute("aria-current", active ? "true" : "false");
  });
}

function ensureHeroPagination(shell) {
  const hero = shell.querySelector(".dashboard-hero--systems");
  const scroller = hero?.querySelector(".system-hero-scroll");
  const panels = scroller ? Array.from(scroller.querySelectorAll(".system-hero-panel")) : [];
  if (!hero || !scroller || panels.length < 2 || hero.querySelector(".jiji-hero-pagination")) return;

  const labels = ["八字", "六爻", "六壬"];
  const navigation = document.createElement("nav");
  navigation.className = "jiji-hero-pagination";
  navigation.setAttribute("aria-label", "术数介绍翻页");

  const buttons = panels.map((panel, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = labels[index] || String(index + 1);
    button.title = `查看${labels[index] || "下一页"}`;
    button.addEventListener("click", () => {
      scroller.scrollTo({ left: panel.offsetLeft, behavior: "smooth" });
      setActiveHeroButton(buttons, index);
    });
    navigation.appendChild(button);
    return button;
  });
  setActiveHeroButton(buttons, 0);
  hero.appendChild(navigation);

  let ticking = false;
  scroller.addEventListener("scroll", () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      const closestIndex = panels.reduce((bestIndex, panel, index) => {
        const currentDistance = Math.abs(panel.offsetLeft - scroller.scrollLeft);
        const bestDistance = Math.abs(panels[bestIndex].offsetLeft - scroller.scrollLeft);
        return currentDistance < bestDistance ? index : bestIndex;
      }, 0);
      setActiveHeroButton(buttons, closestIndex);
      ticking = false;
    });
  }, { passive: true });

  scroller.addEventListener("wheel", (event) => {
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    const atStart = scroller.scrollLeft <= 1;
    const atEnd = scroller.scrollLeft + scroller.clientWidth >= scroller.scrollWidth - 1;
    if ((event.deltaY < 0 && atStart) || (event.deltaY > 0 && atEnd)) return;
    event.preventDefault();
    scroller.scrollBy({ left: event.deltaY, behavior: "auto" });
  }, { passive: false });
}

function decorateRuntime() {
  const shell = document.querySelector("main.shell");
  if (!shell) return;
  applyTheme(shell, readTheme());
  ensureThemeToggle(shell);
  ensureHeroPagination(shell);
  document.body.classList.add("jiji-commercial-ui");
}

const observer = new MutationObserver(decorateRuntime);
observer.observe(document.documentElement, { childList: true, subtree: true });
window.setInterval(decorateRuntime, 1500);
decorateRuntime();
