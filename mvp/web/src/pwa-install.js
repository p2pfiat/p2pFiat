/**
 * PWA installation detection & platform-tailored install prompt controller.
 *
 * Pure helpers (`isStandaloneDisplayMode`, `hasInstalledRelatedApps`,
 * `detectInstallPlatform`, `shouldShowInstallPrompt`, `dismissInstallPrompt`,
 * `markAppInstalled`, `clearAppInstalled`, `getInstallInstructions`) are
 * dependency-injected so they can be unit-tested in Node without a DOM.
 */

export const SS_INSTALL_DISMISSED = "p2pfiat_pwa_install_dismissed_session";
export const LS_INSTALL_NEVER = "p2pfiat_pwa_install_dont_show";
export const LS_INSTALL_COMPLETED = "p2pfiat_pwa_installed";

const STANDALONE_QUERIES = [
  "(display-mode: standalone)",
  "(display-mode: fullscreen)",
  "(display-mode: minimal-ui)",
  "(display-mode: window-controls-overlay)",
];

function safeGet(storage, key) {
  try {
    return storage?.getItem?.(key) ?? null;
  } catch {
    return null;
  }
}

function safeSet(storage, key, value) {
  try {
    storage?.setItem?.(key, value);
  } catch {
    // Storage may be disabled (e.g. private browsing); fail gracefully.
  }
}

function safeRemove(storage, key) {
  try {
    storage?.removeItem?.(key);
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Returns true when the page is already running inside an installed web app
 * container (Home Screen / desktop PWA window / Android TWA) rather than a
 * regular browser tab.
 */
export function isStandaloneDisplayMode(env = globalThis) {
  if (env?.navigator?.standalone === true) return true;
  if (typeof env?.matchMedia === "function") {
    for (const q of STANDALONE_QUERIES) {
      try {
        if (env.matchMedia(q)?.matches === true) return true;
      } catch {
        // Ignore invalid/mocked matchMedia queries.
      }
    }
  }
  const ref = env?.document?.referrer;
  if (typeof ref === "string" && ref.startsWith("android-app://")) return true;
  return false;
}

/**
 * Checks Chromium's `navigator.getInstalledRelatedApps()` API when available.
 * Returns true when at least one related installed app/PWA is reported.
 */
export async function hasInstalledRelatedApps(env = globalThis) {
  if (typeof env?.navigator?.getInstalledRelatedApps !== "function") return false;
  try {
    const apps = await env.navigator.getInstalledRelatedApps();
    return Array.isArray(apps) && apps.length > 0;
  } catch {
    return false;
  }
}

/**
 * Identifies the user's platform (`ios` | `android` | `desktop`), browser, and
 * whether the page is running inside an in-app WebView.
 */
export function detectInstallPlatform(env = globalThis) {
  const ua = String(env?.navigator?.userAgent || "");
  const maxTouchPoints = Number(env?.navigator?.maxTouchPoints || 0);

  let platform = "desktop";
  if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && maxTouchPoints > 1)) {
    platform = "ios";
  } else if (/Android/i.test(ua)) {
    platform = "android";
  }

  const isInAppBrowser =
    /FBAN|FBAV|Instagram|Line\/|MicroMessenger|Twitter|XApp|Telegram|LinkedInApp/i.test(ua) ||
    (platform === "android" && /; wv\)/i.test(ua));

  let browser = "other";
  if (platform === "ios") {
    if (/CriOS/i.test(ua)) browser = "chrome";
    else if (/FxiOS/i.test(ua)) browser = "firefox";
    else if (/EdgiOS/i.test(ua)) browser = "edge";
    else if (/OPiOS/i.test(ua)) browser = "opera";
    else if (/Safari/i.test(ua) && !isInAppBrowser) browser = "safari";
  } else if (platform === "android") {
    if (/SamsungBrowser/i.test(ua)) browser = "samsung";
    else if (/Firefox/i.test(ua)) browser = "firefox";
    else if (/EdgA/i.test(ua)) browser = "edge";
    else if (/Chrome/i.test(ua)) browser = "chrome";
  } else {
    if (/Edg\//i.test(ua)) browser = "edge";
    else if (/Firefox\//i.test(ua)) browser = "firefox";
    else if (/Chrome\//i.test(ua)) browser = "chrome";
    else if (/Safari\//i.test(ua)) browser = "safari";
  }

  return { platform, browser, isInAppBrowser };
}

/**
 * Decides whether the install popup should open automatically on page load.
 */
export function shouldShowInstallPrompt({
  standalone,
  relatedAppInstalled = false,
  sessionStorage,
  localStorage,
  force = false,
} = {}) {
  if (standalone === true) return false;
  if (force === true) return true;
  if (relatedAppInstalled === true) return false;
  if (safeGet(localStorage, LS_INSTALL_COMPLETED) === "1") return false;
  if (safeGet(localStorage, LS_INSTALL_NEVER) === "1") return false;
  if (safeGet(sessionStorage, SS_INSTALL_DISMISSED) === "1") return false;
  return true;
}

/**
 * Records that the user chose to continue in the browser (for this session,
 * or permanently when `dontShowAgain` is true).
 */
export function dismissInstallPrompt({
  sessionStorage,
  localStorage,
  dontShowAgain = false,
} = {}) {
  safeSet(sessionStorage, SS_INSTALL_DISMISSED, "1");
  if (dontShowAgain) {
    safeSet(localStorage, LS_INSTALL_NEVER, "1");
  }
}

export function markAppInstalled(localStorage) {
  safeSet(localStorage, LS_INSTALL_COMPLETED, "1");
}

export function clearAppInstalled(localStorage) {
  safeRemove(localStorage, LS_INSTALL_COMPLETED);
}

/**
 * Builds platform-specific installation instructions for the modal UI.
 */
export function getInstallInstructions(
  platform,
  { browser = "other", isInAppBrowser = false, hasNativePrompt = false } = {}
) {
  if (platform === "ios") {
    let notice = "";
    if (isInAppBrowser) {
      notice = "You're inside an in-app browser. Tap the menu to open this page in Safari first.";
    } else if (browser !== "safari") {
      notice = "Best installed via Safari (or tap Share in Chrome/Firefox on iOS 16.4+).";
    }
    return {
      platform: "ios",
      title: "iPhone / iPad",
      subtitle: "Add p2pFiat to your Home Screen for a full-screen wallet app.",
      notice,
      steps: [
        { icon: "share", text: "Tap the Share button (square with arrow) in your browser bar." },
        { icon: "plus-square", text: 'Scroll down and tap "Add to Home Screen".' },
        { icon: "check", text: 'Tap "Add" in the top-right corner, then open p2pFiat from your Home Screen.' },
      ],
      footnote:
        "Tip: On iPhone, the Home Screen app has its own private storage — keep your nsec1… backup key saved if you already created a wallet in Safari.",
      showNativeButton: false,
    };
  }

  if (platform === "android") {
    const notice = isInAppBrowser
      ? "You're inside an in-app browser. Open this page in Chrome first to install it."
      : "";
    return {
      platform: "android",
      title: "Android",
      subtitle: hasNativePrompt
        ? "Tap Install App below, or install from your browser menu."
        : "Install p2pFiat to your Home Screen for a full-screen wallet app.",
      notice,
      steps: [
        {
          icon: "menu",
          text:
            browser === "samsung"
              ? "Tap the browser menu (≡) at the bottom-right."
              : "Tap the browser menu (⋮) in the top-right corner.",
        },
        { icon: "install", text: 'Tap "Install app" or "Add to Home screen".' },
        { icon: "check", text: 'Confirm by tapping "Install", then launch p2pFiat from your Home Screen.' },
      ],
      footnote: "",
      showNativeButton: Boolean(hasNativePrompt),
    };
  }

  return {
    platform: "desktop",
    title: "Desktop",
    subtitle: hasNativePrompt
      ? "Click Install App below, or use the install icon in your address bar."
      : "Install p2pFiat as a standalone desktop web app.",
    notice: "",
    steps: [
      {
        icon: "install",
        text: "Click the Install icon in your browser's address bar (or open the browser menu ⋮ → Install page as app).",
      },
      { icon: "check", text: 'Click "Install" to open p2pFiat in its own app window.' },
    ],
    footnote:
      "Tip: If you use a browser extension like Alby or nos2x (NIP-07), you can keep using p2pFiat right in your browser.",
    showNativeButton: Boolean(hasNativePrompt),
  };
}

function createStepIconSvg(icon) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("pwa-step-svg");

  const addPath = (d) => {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    p.setAttribute("stroke", "currentColor");
    p.setAttribute("stroke-width", "1.7");
    p.setAttribute("stroke-linecap", "round");
    p.setAttribute("stroke-linejoin", "round");
    svg.appendChild(p);
  };

  if (icon === "share") {
    addPath("M10 3v9m0-9-3 3m3-3 3 3");
    addPath("M5 9H4a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-6a1 1 0 0 0-1-1h-1");
  } else if (icon === "plus-square") {
    addPath("M5 3h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z");
    addPath("M10 7v6M7 10h6");
  } else if (icon === "menu") {
    addPath("M4 6h12M4 10h12M4 14h12");
  } else if (icon === "install") {
    addPath("M10 3v9m0 0-3-3m3 3 3-3");
    addPath("M4 14v2a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1v-2");
  } else {
    addPath("M5 10.5 8.5 14 15 6.5");
  }

  return svg;
}

/**
 * Initializes the PWA install detection & modal UI in the browser.
 */
export function initPwaInstallPrompt({ showToast } = {}) {
  if (typeof window === "undefined" || typeof document === "undefined") return;

  const modal = document.getElementById("pwa-install-modal");
  if (!modal) return;

  const closeBtn = document.getElementById("pwa-close-btn");
  const continueBtn = document.getElementById("pwa-continue-btn");
  const nativeBtn = document.getElementById("pwa-native-install-btn");
  const dontShowCb = document.getElementById("pwa-dont-show-cb");
  const noticeEl = document.getElementById("pwa-install-notice");
  const subtitleEl = document.getElementById("pwa-install-subtitle");
  const stepsEl = document.getElementById("pwa-install-steps");
  const footnoteEl = document.getElementById("pwa-install-footnote");
  const footerBtn = document.getElementById("footer-install-btn");
  const footerSep = document.getElementById("footer-install-sep");
  const tabBtns = Array.from(modal.querySelectorAll(".pwa-tab-btn[data-pwa-platform]"));

  const hideFooterBtn = () => {
    footerBtn?.classList.add("hidden");
    footerSep?.classList.add("hidden");
  };

  if (isStandaloneDisplayMode(window)) {
    modal.classList.add("hidden");
    hideFooterBtn();
    return;
  }

  footerBtn?.classList.remove("hidden");
  footerSep?.classList.remove("hidden");

  let deferredPrompt = null;
  const detected = detectInstallPlatform(window);
  let activePlatform = detected.platform;

  const renderPlatform = (platform) => {
    activePlatform = platform;
    for (const btn of tabBtns) {
      const match = btn.getAttribute("data-pwa-platform") === platform;
      btn.classList.toggle("active", match);
      btn.setAttribute("aria-selected", match ? "true" : "false");
    }

    const info = getInstallInstructions(platform, {
      browser: detected.browser,
      isInAppBrowser: detected.isInAppBrowser,
      hasNativePrompt: Boolean(deferredPrompt) && platform !== "ios",
    });

    if (subtitleEl) subtitleEl.textContent = info.subtitle;

    if (noticeEl) {
      if (info.notice) {
        noticeEl.textContent = info.notice;
        noticeEl.classList.remove("hidden");
      } else {
        noticeEl.textContent = "";
        noticeEl.classList.add("hidden");
      }
    }

    if (stepsEl) {
      stepsEl.replaceChildren();
      info.steps.forEach((step, idx) => {
        const li = document.createElement("li");
        li.className = "pwa-step";

        const num = document.createElement("span");
        num.className = "pwa-step-num";
        num.textContent = String(idx + 1);

        const iconWrap = document.createElement("span");
        iconWrap.className = "pwa-step-icon";
        iconWrap.appendChild(createStepIconSvg(step.icon));

        const text = document.createElement("span");
        text.className = "pwa-step-text";
        text.textContent = step.text;

        li.appendChild(num);
        li.appendChild(iconWrap);
        li.appendChild(text);
        stepsEl.appendChild(li);
      });
    }

    if (footnoteEl) {
      if (info.footnote) {
        footnoteEl.textContent = info.footnote;
        footnoteEl.classList.remove("hidden");
      } else {
        footnoteEl.textContent = "";
        footnoteEl.classList.add("hidden");
      }
    }

    if (nativeBtn) {
      nativeBtn.classList.toggle("hidden", !info.showNativeButton);
    }
  };

  const closeModal = ({ persist = true } = {}) => {
    modal.classList.add("hidden");
    if (persist) {
      dismissInstallPrompt({
        sessionStorage: window.sessionStorage,
        localStorage: window.localStorage,
        dontShowAgain: Boolean(dontShowCb?.checked),
      });
    }
  };

  const openModal = (platform = detected.platform) => {
    renderPlatform(platform);
    if (dontShowCb) {
      dontShowCb.checked = safeGet(window.localStorage, LS_INSTALL_NEVER) === "1";
    }
    modal.classList.remove("hidden");
  };

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredPrompt = e;
    clearAppInstalled(window.localStorage);
    renderPlatform(activePlatform);
  });

  window.addEventListener("appinstalled", () => {
    markAppInstalled(window.localStorage);
    deferredPrompt = null;
    closeModal({ persist: false });
    hideFooterBtn();
    showToast?.("✅ p2pFiat installed as a web app!");
  });

  if (typeof window.matchMedia === "function") {
    try {
      const mql = window.matchMedia("(display-mode: standalone)");
      const onChange = (ev) => {
        if (ev?.matches) {
          closeModal({ persist: false });
          hideFooterBtn();
        }
      };
      if (typeof mql?.addEventListener === "function") {
        mql.addEventListener("change", onChange);
      } else if (typeof mql?.addListener === "function") {
        mql.addListener(onChange);
      }
    } catch {
      // Ignore matchMedia listener errors.
    }
  }

  for (const btn of tabBtns) {
    btn.addEventListener("click", () => {
      const p = btn.getAttribute("data-pwa-platform") || "ios";
      renderPlatform(p);
    });
  }

  nativeBtn?.addEventListener("click", async () => {
    if (!deferredPrompt) return;
    const promptEvent = deferredPrompt;
    deferredPrompt = null;
    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      renderPlatform(activePlatform);
      if (choice?.outcome === "accepted") {
        markAppInstalled(window.localStorage);
        closeModal({ persist: false });
      }
    } catch {
      renderPlatform(activePlatform);
    }
  });

  continueBtn?.addEventListener("click", () => closeModal({ persist: true }));
  closeBtn?.addEventListener("click", () => closeModal({ persist: true }));
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeModal({ persist: true });
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !modal.classList.contains("hidden")) {
      closeModal({ persist: true });
    }
  });
  footerBtn?.addEventListener("click", () => openModal(detected.platform));

  (async () => {
    const relatedAppInstalled = await hasInstalledRelatedApps(window);
    if (
      shouldShowInstallPrompt({
        standalone: isStandaloneDisplayMode(window),
        relatedAppInstalled,
        sessionStorage: window.sessionStorage,
        localStorage: window.localStorage,
      })
    ) {
      openModal(detected.platform);
    }
  })();
}
