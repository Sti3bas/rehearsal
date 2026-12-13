import type { ConsoleMessage, Page, Request, Response } from "@playwright/test";

export interface HydrationSnapshot {
  consoleMessages: string[];
  pageErrors: string[];
  failedRequests: string[];
  errorResponses: string[];
}

export interface HydrationDiagnostics {
  snapshot(): HydrationSnapshot;
  stop(): void;
}

type NuxtWindow = Window & {
  useNuxtApp?: () => { isHydrating?: boolean };
};

export interface HydrationOptions {
  hydrationTimeout?: number;
  diagnostics?: HydrationDiagnostics;
}

export type NuxtGotoOptions = NonNullable<Parameters<Page["goto"]>[1]> & HydrationOptions;

const opaqueValue = /[A-Za-z0-9_-]{32,}/g;
const maxEntries = 20;

function displayURL(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return url.protocol;
    return (url.origin + url.pathname.replace(opaqueValue, "[redacted]")).slice(0, 600);
  } catch {
    return "[invalid URL]";
  }
}

function displayText(value: string) {
  return value
    .replace(/https?:\/\/[^\s"'()<>]+/gi, displayURL)
    .replace(/\?[^\s"'()<>]+/g, "?[redacted]")
    .replace(opaqueValue, "[redacted]")
    .slice(0, 600);
}

export function beginHydrationDiagnostics(page: Page): HydrationDiagnostics {
  const consoleMessages = new Set<string>();
  const pageErrors = new Set<string>();
  const failedRequests = new Set<string>();
  const errorResponses = new Set<string>();

  function onConsole(message: ConsoleMessage) {
    if (consoleMessages.size < maxEntries && ["warning", "error"].includes(message.type())) {
      consoleMessages.add(`${message.type()}: ${displayText(message.text())}`);
    }
  }
  function onError(error: Error) {
    if (pageErrors.size < maxEntries) pageErrors.add(displayText(error.message));
  }
  function onFailure(request: Request) {
    if (failedRequests.size >= maxEntries) return;
    const reason = displayText(request.failure()?.errorText ?? "failed");
    failedRequests.add(`${request.method()} ${displayURL(request.url())} — ${reason}`);
  }
  function onResponse(response: Response) {
    if (response.status() >= 400 && errorResponses.size < maxEntries) {
      errorResponses.add(`${response.status()} ${response.request().method()} ${displayURL(response.url())}`);
    }
  }

  page.on("console", onConsole);
  page.on("pageerror", onError);
  page.on("requestfailed", onFailure);
  page.on("response", onResponse);
  return {
    snapshot: () => ({
      consoleMessages: [...consoleMessages],
      pageErrors: [...pageErrors],
      failedRequests: [...failedRequests],
      errorResponses: [...errorResponses],
    }),
    stop() {
      page.off("console", onConsole);
      page.off("pageerror", onError);
      page.off("requestfailed", onFailure);
      page.off("response", onResponse);
    },
  };
}

export function collectHydrationWarnings(page: Page) {
  const warnings: string[] = [];
  function onConsole(message: ConsoleMessage) {
    if (["warning", "error"].includes(message.type()) && /hydration|mismatch/i.test(message.text())) {
      warnings.push(displayText(message.text()));
    }
  }
  page.on("console", onConsole);
  return {
    warnings,
    nodeMismatches: () => warnings.filter((text) => /(?:node|children|text content) mismatch/i.test(text)),
    stop: () => { page.off("console", onConsole); },
  };
}

async function hydrationState(page: Page) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      page.evaluate(() => {
        const app = (window as NuxtWindow).useNuxtApp?.();
        const root = document.querySelector("#__nuxt, [data-v-app]");
        return `useNuxtApp=${Boolean(app)} isHydrating=${app?.isHydrating ?? null} rootMounted=${Boolean(root)}`;
      }),
      new Promise<string>((resolve) => { timer = setTimeout(() => resolve("unavailable"), 1_000); }),
    ]);
  } catch {
    return "unavailable";
  } finally {
    clearTimeout(timer);
  }
}

function hydrationBudget(timeout = 15_000) {
  if (!Number.isSafeInteger(timeout) || timeout <= 0) {
    throw new Error("hydrationTimeout must be a positive integer in milliseconds.");
  }
  return timeout;
}

export async function waitForNuxtHydration(page: Page, options: HydrationOptions = {}) {
  const timeout = hydrationBudget(options.hydrationTimeout);
  const diagnostics = options.diagnostics ?? beginHydrationDiagnostics(page);
  try {
    const ready = await page.waitForFunction(
      () => (window as NuxtWindow).useNuxtApp?.().isHydrating === false,
      undefined, { timeout },
    );
    await ready.dispose();
  } catch (cause) {
    if (!(cause instanceof Error) || cause.name !== "TimeoutError") throw cause;
    const snapshot = diagnostics.snapshot();
    const lines = [
      `Hydration did not become ready within ${timeout}ms for ${displayURL(page.url())}.`,
      `Hydration state: ${await hydrationState(page)}`,
    ];
    for (const [title, entries] of [
      ["Console", snapshot.consoleMessages],
      ["Page errors", snapshot.pageErrors],
      ["Requests failed", snapshot.failedRequests],
      ["Responses >= 400", snapshot.errorResponses],
    ] as const) {
      if (entries.length) lines.push(`${title} (${entries.length}):`, ...entries);
    }
    throw new Error(lines.join("\n"), { cause });
  } finally {
    if (!options.diagnostics) diagnostics.stop();
  }
}

export async function gotoNuxt(page: Page, url: string, options: NuxtGotoOptions = {}) {
  const { hydrationTimeout, diagnostics: provided, ...navigation } = options;
  const timeout = hydrationBudget(hydrationTimeout);
  const diagnostics = provided ?? beginHydrationDiagnostics(page);
  try {
    const response = await page.goto(url, { waitUntil: "domcontentloaded", ...navigation });
    await waitForNuxtHydration(page, { hydrationTimeout: timeout, diagnostics });
    return response;
  } finally {
    if (!provided) diagnostics.stop();
  }
}
