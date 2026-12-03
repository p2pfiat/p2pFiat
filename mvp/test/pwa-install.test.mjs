import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SS_INSTALL_DISMISSED,
  LS_INSTALL_NEVER,
  LS_INSTALL_COMPLETED,
  isStandaloneDisplayMode,
  hasInstalledRelatedApps,
  detectInstallPlatform,
  shouldShowInstallPrompt,
  dismissInstallPrompt,
  markAppInstalled,
  clearAppInstalled,
  getInstallInstructions,
} from "../web/src/pwa-install.js";

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

describe("pwa-install: standalone & related-app detection", () => {
  it("detects iOS navigator.standalone === true", () => {
    assert.equal(isStandaloneDisplayMode({ navigator: { standalone: true } }), true);
  });

  it("detects standalone, fullscreen, minimal-ui, and window-controls-overlay media queries", () => {
    for (const mode of ["standalone", "fullscreen", "minimal-ui", "window-controls-overlay"]) {
      const env = {
        matchMedia: (q) => ({ matches: q === `(display-mode: ${mode})` }),
      };
      assert.equal(isStandaloneDisplayMode(env), true, `expected true for ${mode}`);
    }
  });

  it("detects android-app:// referrer", () => {
    assert.equal(
      isStandaloneDisplayMode({
        navigator: {},
        matchMedia: () => ({ matches: false }),
        document: { referrer: "android-app://org.p2pfiat.twa/" },
      }),
      true
    );
  });

  it("returns false in a regular browser tab", () => {
    assert.equal(
      isStandaloneDisplayMode({
        navigator: { standalone: false },
        matchMedia: () => ({ matches: false }),
        document: { referrer: "https://p2pfiat.github.io/" },
      }),
      false
    );
  });

  it("checks navigator.getInstalledRelatedApps safely", async () => {
    assert.equal(
      await hasInstalledRelatedApps({
        navigator: {
          getInstalledRelatedApps: async () => [{ platform: "webapp", url: "https://p2pfiat.github.io/" }],
        },
      }),
      true
    );
    assert.equal(
      await hasInstalledRelatedApps({
        navigator: { getInstalledRelatedApps: async () => [] },
      }),
      false
    );
    assert.equal(await hasInstalledRelatedApps({ navigator: {} }), false);
    assert.equal(
      await hasInstalledRelatedApps({
        navigator: {
          getInstalledRelatedApps: async () => {
            throw new Error("blocked");
          },
        },
      }),
      false
    );
  });
});

describe("pwa-install: platform & browser detection", () => {
  it("detects iPhone Safari", () => {
    const res = detectInstallPlatform({
      navigator: {
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
      },
    });
    assert.deepEqual(res, { platform: "ios", browser: "safari", isInAppBrowser: false });
  });

  it("detects iPadOS desktop-mode UA via maxTouchPoints > 1", () => {
    const res = detectInstallPlatform({
      navigator: {
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15",
        maxTouchPoints: 5,
      },
    });
    assert.deepEqual(res, { platform: "ios", browser: "safari", isInAppBrowser: false });
  });

  it("detects iPhone Chrome (CriOS) and iPhone Instagram in-app browser", () => {
    assert.deepEqual(
      detectInstallPlatform({
        navigator: {
          userAgent:
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/123.0.0.0 Mobile/15E148 Safari/604.1",
        },
      }),
      { platform: "ios", browser: "chrome", isInAppBrowser: false }
    );

    const ig = detectInstallPlatform({
      navigator: {
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/21E219 Instagram 324.0.0.15.109",
      },
    });
    assert.equal(ig.platform, "ios");
    assert.equal(ig.isInAppBrowser, true);
  });

  it("detects Android Chrome, Firefox, Samsung Internet, and WebView", () => {
    assert.deepEqual(
      detectInstallPlatform({
        navigator: {
          userAgent:
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Mobile Safari/537.36",
        },
      }),
      { platform: "android", browser: "chrome", isInAppBrowser: false }
    );

    assert.deepEqual(
      detectInstallPlatform({
        navigator: {
          userAgent: "Mozilla/5.0 (Android 14; Mobile; rv:124.0) Gecko/124.0 Firefox/124.0",
        },
      }),
      { platform: "android", browser: "firefox", isInAppBrowser: false }
    );

    assert.deepEqual(
      detectInstallPlatform({
        navigator: {
          userAgent:
            "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/24.0 Chrome/117.0.0.0 Mobile Safari/537.36",
        },
      }),
      { platform: "android", browser: "samsung", isInAppBrowser: false }
    );

    const wv = detectInstallPlatform({
      navigator: {
        userAgent:
          "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/123.0.0.0 Mobile Safari/537.36",
      },
    });
    assert.equal(wv.platform, "android");
    assert.equal(wv.isInAppBrowser, true);
  });

  it("detects desktop browsers", () => {
    const winChrome = detectInstallPlatform({
      navigator: {
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
        maxTouchPoints: 0,
      },
    });
    assert.deepEqual(winChrome, { platform: "desktop", browser: "chrome", isInAppBrowser: false });

    const macSafari = detectInstallPlatform({
      navigator: {
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15",
        maxTouchPoints: 0,
      },
    });
    assert.deepEqual(macSafari, { platform: "desktop", browser: "safari", isInAppBrowser: false });
  });
});

describe("pwa-install: instructions & prompt persistence", () => {
  it("builds distinct iOS, Android, and Desktop instructions", () => {
    const ios = getInstallInstructions("ios", { browser: "safari", hasNativePrompt: true });
    assert.equal(ios.showNativeButton, false);
    assert.equal(ios.notice, "");
    assert.ok(ios.steps.some((s) => s.text.includes("Share")));
    assert.ok(ios.steps.some((s) => s.text.includes("Add to Home Screen")));
    assert.ok(ios.footnote.includes("nsec1"));

    const iosChrome = getInstallInstructions("ios", { browser: "chrome" });
    assert.ok(iosChrome.notice.includes("Safari"));

    const iosInApp = getInstallInstructions("ios", { isInAppBrowser: true });
    assert.ok(iosInApp.notice.includes("in-app browser"));

    const androidPrompt = getInstallInstructions("android", {
      browser: "chrome",
      hasNativePrompt: true,
    });
    assert.equal(androidPrompt.showNativeButton, true);
    assert.ok(androidPrompt.steps[0].text.includes("⋮"));

    const androidSamsung = getInstallInstructions("android", {
      browser: "samsung",
      hasNativePrompt: false,
    });
    assert.equal(androidSamsung.showNativeButton, false);
    assert.ok(androidSamsung.steps[0].text.includes("≡"));

    const androidInApp = getInstallInstructions("android", { isInAppBrowser: true });
    assert.ok(androidInApp.notice.includes("Chrome"));

    const desktop = getInstallInstructions("desktop", { browser: "edge", hasNativePrompt: true });
    assert.equal(desktop.showNativeButton, true);
    assert.ok(desktop.footnote.includes("NIP-07"));
  });

  it("suppresses when standalone or related app installed, and persists dismissals", () => {
    const sessionStorage = makeMemoryStorage();
    const localStorage = makeMemoryStorage();

    assert.equal(shouldShowInstallPrompt({ standalone: true, sessionStorage, localStorage }), false);
    assert.equal(
      shouldShowInstallPrompt({ standalone: true, sessionStorage, localStorage, force: true }),
      false
    );
    assert.equal(
      shouldShowInstallPrompt({
        standalone: false,
        relatedAppInstalled: true,
        sessionStorage,
        localStorage,
      }),
      false
    );
    assert.equal(shouldShowInstallPrompt({ standalone: false, sessionStorage, localStorage }), true);

    dismissInstallPrompt({ sessionStorage, localStorage, dontShowAgain: false });
    assert.equal(sessionStorage.getItem(SS_INSTALL_DISMISSED), "1");
    assert.equal(localStorage.getItem(LS_INSTALL_NEVER), null);
    assert.equal(shouldShowInstallPrompt({ standalone: false, sessionStorage, localStorage }), false);
    assert.equal(
      shouldShowInstallPrompt({ standalone: false, sessionStorage, localStorage, force: true }),
      true
    );

    const freshSession = makeMemoryStorage();
    assert.equal(
      shouldShowInstallPrompt({ standalone: false, sessionStorage: freshSession, localStorage }),
      true
    );

    dismissInstallPrompt({ sessionStorage: freshSession, localStorage, dontShowAgain: true });
    assert.equal(localStorage.getItem(LS_INSTALL_NEVER), "1");
    assert.equal(
      shouldShowInstallPrompt({
        standalone: false,
        sessionStorage: makeMemoryStorage(),
        localStorage,
      }),
      false
    );

    const cleanLocal = makeMemoryStorage();
    markAppInstalled(cleanLocal);
    assert.equal(cleanLocal.getItem(LS_INSTALL_COMPLETED), "1");
    assert.equal(
      shouldShowInstallPrompt({
        standalone: false,
        sessionStorage: makeMemoryStorage(),
        localStorage: cleanLocal,
      }),
      false
    );

    clearAppInstalled(cleanLocal);
    assert.equal(cleanLocal.getItem(LS_INSTALL_COMPLETED), null);
    assert.equal(
      shouldShowInstallPrompt({
        standalone: false,
        sessionStorage: makeMemoryStorage(),
        localStorage: cleanLocal,
      }),
      true
    );
  });
});
