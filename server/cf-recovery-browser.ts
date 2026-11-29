import type { Browser, LaunchOptions } from "puppeteer-core";
import { CHROMIUM_LAUNCH_ARGS } from "./puppeteerCapture";

// SSO needs navigation and cookies, not Puppeteer's network-event tracking.
// Network.enable was hanging during newPage() on the production Chromium.
export const CF_RECOVERY_BROWSER_OPTIONS: LaunchOptions = {
  headless: true,
  timeout: 15_000,
  protocolTimeout: 12_000,
  networkEnabled: false,
  args: CHROMIUM_LAUNCH_ARGS.filter(arg => arg !== "--single-process"),
};

export async function withCfRecoveryBrowser<T>(
  launch: () => Promise<Browser>,
  recover: (browser: Browser) => Promise<T>,
  timeoutMs = 40_000,
  closeTimeoutMs = 1_000,
): Promise<T> {
  let browser: Browser | undefined;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const kill = (target?: Browser) => {
    try { target?.process()?.kill("SIGKILL"); } catch { /* Already exited. */ }
  };
  const work = Promise.resolve().then(launch).then(async instance => {
    browser = instance;
    if (expired) {
      kill(instance);
      throw new Error("ClickFunnels sign-in recovery timed out.");
    }
    return recover(instance);
  });
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          kill(browser);
          reject(new Error("ClickFunnels sign-in recovery timed out."));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (browser) {
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve().then(() => browser!.close()).catch(() => undefined),
          new Promise<void>(resolve => {
            closeTimer = setTimeout(() => { kill(browser); resolve(); }, closeTimeoutMs);
          }),
        ]);
      } finally { clearTimeout(closeTimer); }
    }
  }
}
