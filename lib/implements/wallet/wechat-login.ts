function luminance(channels: number[]): number {
  const linear = channels.map(channel => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

const dialogStyles = `
  .dc-wechat-overlay {
    position: fixed; inset: 0; z-index: 2147483647;
    display: flex; align-items: center; justify-content: center;
    padding: 20px; background: rgba(15, 23, 42, .42);
  }
  .dc-wechat-panel {
    box-sizing: border-box; position: relative; width: 100%; max-width: 400px;
    max-height: 100%; overflow: auto; overscroll-behavior: contain;
    padding: 24px 22px 14px;
    border: 1px solid rgba(15, 23, 42, .08);
    border-radius: 24px; background: #fff; color: #172033;
    box-shadow: 0 12px 54px rgba(15, 23, 42, .23);
    font: 16px/1.5 system-ui, sans-serif;
  }
  .dc-wechat-art {
    display: flex; align-items: center; justify-content: center;
    height: 94px; margin: 0 0 20px; border-radius: 17px;
    background: radial-gradient(ellipse at center, var(--dc-wechat-tint), transparent 78%), #f8fafc;
  }
  .dc-wechat-art-tile {
    box-sizing: border-box; position: relative; display: grid; place-items: center;
    width: 48px; height: 48px; border-radius: 14px; background: #fff;
    border: 1px solid #e6ebf2; box-shadow: 0 4px 12px rgba(15, 23, 42, .08);
  }
  .dc-wechat-bubble {
    position: absolute; width: 20px; height: 15px; top: 12px; left: 10px;
    border-radius: 55%; background: #07834f;
  }
  .dc-wechat-bubble::after {
    content: ""; position: absolute; bottom: -3px; left: 4px;
    border: 3px solid transparent; border-left-color: #07834f;
  }
  .dc-wechat-bubble + .dc-wechat-bubble {
    width: 17px; height: 13px; top: 20px; left: 21px; box-shadow: 0 0 0 2px #fff;
  }
  .dc-wechat-app-mark {
    display: grid; place-items: center; width: 26px; height: 26px; border-radius: 8px;
    background: var(--dc-wechat-accent); color: var(--dc-wechat-ink);
    font: 650 14px/1 system-ui, sans-serif;
  }
  .dc-wechat-track {
    position: relative; width: 62px; height: 2px; margin: 0 9px;
    border-radius: 2px; background: #d3deeb;
  }
  .dc-wechat-track::after {
    content: ""; position: absolute; top: -2px; left: 0; width: 6px; height: 6px;
    border-radius: 50%; background: var(--dc-wechat-link);
    animation: dc-wechat-flow 2400ms ease-in-out infinite;
  }
  .dc-wechat-panel h2 {
    margin: 0 44px 0 0; color: inherit; font: 650 22px/1.3 system-ui, sans-serif;
  }
  .dc-wechat-app {
    margin: 6px 44px 0 0; color: #526078; font-size: 14px; overflow-wrap: anywhere;
  }
  .dc-wechat-panel button {
    box-sizing: border-box; appearance: none; margin: 0; border: 0;
    background: transparent; padding: 0; color: inherit; font: inherit; cursor: pointer;
  }
  .dc-wechat-panel button:focus-visible { outline: 2px solid var(--dc-wechat-link); outline-offset: 3px; }
  .dc-wechat-panel button:disabled { cursor: default; }
  .dc-wechat-panel .dc-wechat-primary {
    display: flex; align-items: center; justify-content: center; gap: 9px;
    width: 100%; min-height: 50px; margin-top: 24px; padding: 10px 16px;
    border-radius: 13px; background: var(--dc-wechat-accent); color: var(--dc-wechat-ink);
    font-weight: 650; transition: transform 120ms ease-out, opacity 120ms ease-out;
  }
  .dc-wechat-primary:active { transform: scale(.985); }
  .dc-wechat-primary:disabled { opacity: .8; }
  .dc-wechat-panel .dc-wechat-other {
    display: block; min-height: 44px; margin: 5px auto 0; padding: 0 10px;
    color: var(--dc-wechat-link); font-size: 14px; text-decoration: underline;
    text-decoration-thickness: 1px; text-underline-offset: 4px;
  }
  .dc-wechat-panel .dc-wechat-close {
    position: absolute; top: 16px; right: 16px; width: 44px; height: 44px;
    border-radius: 50%; color: #526078; font: 23px/1 system-ui, sans-serif;
  }
  .dc-wechat-close:active { background: #eef2f6; }
  .dc-wechat-status { color: #9f1239; font-size: 14px; text-align: center; }
  .dc-wechat-primary[aria-disabled="true"]::before {
    content: ""; box-sizing: border-box; width: 16px; height: 16px;
    border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%;
    animation: dc-wechat-spin 700ms linear infinite;
  }
  @keyframes dc-wechat-flow {
    0% { transform: translateX(0); opacity: 0; }
    18%, 62% { opacity: 1; }
    78%, 100% { transform: translateX(56px); opacity: 0; }
  }
  @keyframes dc-wechat-spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) {
    .dc-wechat-track::after { animation: none; left: 28px; }
    .dc-wechat-primary[aria-disabled="true"]::before { animation: none; }
    .dc-wechat-panel .dc-wechat-primary { transition: none; }
  }
`;

export function showWechatLogin(
  { appName, themeColor }: { appName?: string; themeColor?: string },
  authorize: () => void,
): Promise<"other" | "cancel"> {
  const accent = typeof themeColor === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(themeColor)
    ? themeColor
    : "#087844";
  const hex = accent.length === 4
    ? accent.slice(1).split("").map(digit => digit + digit).join("")
    : accent.slice(1);
  const channels = [0, 2, 4].map(offset => parseInt(hex.slice(offset, offset + 2), 16));
  const lightAccent = luminance(channels) > 0.179;
  const buttonText = lightAccent ? "#000" : "#fff";
  const linkColor = lightAccent
    ? `rgb(${channels.map(channel => Math.round(channel * 0.45)).join(",")})`
    : accent;

  return new Promise(resolve => {
    const previousFocus = document.activeElement as HTMLElement | null;
    const overlay = document.createElement("div");
    overlay.className = "dc-wechat-overlay";
    const styles = document.createElement("style");
    styles.textContent = dialogStyles;
    const panel = document.createElement("section");
    panel.className = "dc-wechat-panel";
    panel.style.setProperty("--dc-wechat-accent", accent);
    panel.style.setProperty("--dc-wechat-ink", buttonText);
    panel.style.setProperty("--dc-wechat-link", linkColor);
    panel.style.setProperty("--dc-wechat-tint", `rgba(${channels.join(",")},.15)`);
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    const title = document.createElement("h2");
    title.textContent = "微信登录";
    const name = appName?.trim();
    panel.setAttribute("aria-label", name ? `登录 ${name}` : title.textContent);
    const art = document.createElement("div");
    art.className = "dc-wechat-art";
    art.setAttribute("aria-hidden", "true");
    const wechatTile = document.createElement("span");
    wechatTile.className = "dc-wechat-art-tile";
    const bubble = document.createElement("span");
    bubble.className = "dc-wechat-bubble";
    wechatTile.append(bubble, bubble.cloneNode());
    const track = document.createElement("span");
    track.className = "dc-wechat-track";
    const appTile = document.createElement("span");
    appTile.className = "dc-wechat-art-tile";
    const appMark = document.createElement("span");
    appMark.className = "dc-wechat-app-mark";
    appMark.textContent = Array.from(name || "应用")[0];
    appTile.append(appMark);
    art.append(wechatTile, track, appTile);
    panel.append(art, title);
    if (name) {
      const app = document.createElement("p");
      app.className = "dc-wechat-app";
      app.textContent = name;
      panel.append(app);
    }

    const primary = document.createElement("button");
    const other = document.createElement("button");
    const cancel = document.createElement("button");
    const buttons = [cancel, primary, other];
    for (const button of buttons) button.type = "button";
    primary.className = "dc-wechat-primary";
    other.className = "dc-wechat-other";
    cancel.className = "dc-wechat-close";
    primary.textContent = "微信授权登录";
    other.textContent = "其他登录方式";
    cancel.textContent = "×";
    cancel.setAttribute("aria-label", "取消");
    const status = document.createElement("div");
    status.setAttribute("role", "status");
    status.className = "dc-wechat-status";

    const finish = (choice: "other" | "cancel") => {
      document.removeEventListener("keydown", onKeyDown, true);
      overlay.remove();
      previousFocus?.focus({ preventScroll: true });
      resolve(choice);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !cancel.disabled) {
        event.preventDefault();
        finish("cancel");
      }
      if (event.key === "Tab") {
        event.preventDefault();
        if (primary.disabled) return;
        const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const next = current === -1
          ? (event.shiftKey ? buttons.length - 1 : 0)
          : (current + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length;
        buttons[next].focus();
      }
    };
    primary.onclick = () => {
      primary.textContent = "正在打开微信授权…";
      status.textContent = "";
      panel.setAttribute("aria-busy", "true");
      primary.setAttribute("aria-disabled", "true");
      for (const button of buttons) button.disabled = true;
      try {
        authorize();
      } catch (reason) {
        primary.textContent = "微信授权登录";
        status.textContent = reason instanceof Error ? reason.message : "微信授权跳转失败，请重试";
        panel.removeAttribute("aria-busy");
        primary.removeAttribute("aria-disabled");
        for (const button of buttons) button.disabled = false;
        primary.focus();
      }
    };
    other.onclick = () => finish("other");
    cancel.onclick = () => finish("cancel");
    overlay.onclick = event => {
      if (event.target === overlay && !cancel.disabled) finish("cancel");
    };
    panel.append(cancel, primary, other, status);
    overlay.append(styles, panel);
    document.body.appendChild(overlay);
    document.addEventListener("keydown", onKeyDown, true);
    primary.focus({ preventScroll: true });
  });
}
