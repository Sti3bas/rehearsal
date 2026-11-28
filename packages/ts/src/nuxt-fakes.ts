import { expect, type Page, type Request as BrowserRequest, type Route } from "@playwright/test";
import { FakeBridge, fakeBridgeHeader } from "./fake-bridge.js";
import { checkNuxtRelay } from "./nuxt-readiness.js";
import { encodeRouteResponse, mockResponse, wait, type FakeMethod, type FakeResponse } from "./routes.js";
import { capabilityHeader, loopback, markerHeader } from "./transport.js";

export const passthrough = Symbol("rehearsal.nuxt.passthrough");
export type NuxtFakePattern = `${FakeMethod | "*"} ${"http" | "https"}://${string}`;
export type NuxtFakeResponse<Json = unknown> =
  | (FakeResponse<Json> & { once?: never; times?: never; networkError?: false })
  | { networkError: true; delay?: number; status?: never; headers?: never; body?: never; json?: never; once?: never; times?: never }
  | typeof passthrough;
export type NuxtFakeHandler<Json = unknown> = (request: Request) => NuxtFakeResponse<Json> | Promise<NuxtFakeResponse<Json>>;
export type NuxtFakeRule<Json = unknown> = NuxtFakeResponse<Json> | readonly NuxtFakeResponse<Json>[] | NuxtFakeHandler<Json>;
export type NuxtFakeRules = Partial<Record<NuxtFakePattern, NuxtFakeRule>>;
export interface NuxtFakeOptions {
  scope?: "both" | "browser";
}
export type NuxtHold = NuxtFakeHandler & { release(): void; count(): number };
export interface NuxtNavigationOptions {
  state?: Record<string, string | number | boolean | null>;
  expect?: string | RegExp;
}

interface Rule {
  scope: "both" | "browser";
  method: string;
  url: RegExp;
  includesQuery: boolean;
  needsBody: boolean;
  handler: NuxtFakeHandler;
}

export class NuxtFakes {
  private rules: Rule[] = [];
  private holds = new Set<NuxtHold>();
  private bridge = new FakeBridge();
  private routing?: ReturnType<Page["route"]>;
  private connection?: Promise<{ port: number; token: string; id: string }>;
  private routePattern = /^https?:\/\//;
  private frontend: URL;

  constructor(private page: Page, frontend: string, private base?: string) {
    this.frontend = new URL(frontend);
    if (!loopback(this.frontend)) throw new Error("Rehearsal Nuxt fakes require a loopback frontend URL.");
  }

  async fake(rules: NuxtFakeRules, { scope = "both" }: NuxtFakeOptions = {}) {
    const registered = Object.entries(rules).flatMap(([key, response]) => response === undefined ? [] : [this.rule(key, response, scope)]);
    if (!registered.length) return;
    if (scope === "both") {
      await (this.connection ??= this.startSSR().catch((error) => {
        this.connection = undefined;
        throw error;
      }));
    }
    await (this.routing ??= this.page.route(this.routePattern, this.intercept));
    this.rules.unshift(...registered.reverse());
  }

  clearFakes() {
    this.rules = [];
    for (const hold of this.holds) hold.release();
  }

  hold(): NuxtHold {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => { release = resolve; });
    let count = 0;
    const hold = Object.assign(async () => {
      count++;
      await promise;
      return passthrough as typeof passthrough;
    }, {
      release: () => {
        this.holds.delete(hold);
        release();
      },
      count: () => count,
    });
    this.holds.add(hold);
    return hold;
  }

  async navigate(page: Page, path: string, options: NuxtNavigationOptions = {}) {
    type Location = { path: string; query?: object; hash?: string; state?: NuxtNavigationOptions["state"] };
    type Router = {
      currentRoute: { value: { fullPath: string } };
      push(to: string | Location): Promise<unknown>;
      resolve(to: string | Location): Location & { href: string };
    };
    type VueRoot = Element & { __vue_app__?: { config: { globalProperties: { $router?: Router } } } };
    const router = await page.waitForFunction(() => {
      const useNuxtApp = (window as Window & {
        useNuxtApp?: () => { vueApp: { _container?: Element }; $router?: Router };
      }).useNuxtApp;
      try {
        const app = useNuxtApp?.();
        if (app?.vueApp._container && app.$router) return app.$router;
      } catch {
      }
      const root = (document.getElementById("__nuxt") ?? document.body) as VueRoot;
      return root.__vue_app__?.config.globalProperties.$router;
    });
    const documentURL = page.url();
    let href: string;
    try {
      href = await router.evaluate(async (router, { path, state }) => {
        const target = path.startsWith("#") ? router!.currentRoute.value.fullPath.split("#", 1)[0] + path : path;
        const { path: pathname, query, hash } = router!.resolve(target);
        const destination = state ? { path: pathname, query, hash, state } : target;
        const { href } = router!.resolve(destination);
        await router!.push(destination);
        return href;
      }, { path, state: options.state });
    } finally {
      await router.dispose();
    }
    const target = options.expect ?? href;
    const base = options.expect === undefined || (typeof target === "string" && target.startsWith("#"))
      ? documentURL : this.frontend;
    await expect(page).toHaveURL(typeof target === "string" ? new URL(target, base).href : target);
  }

  async close() {
    this.clearFakes();
    try {
      if (this.routing) await this.page.unroute(this.routePattern, this.intercept);
    } finally {
      await this.bridge.close();
    }
  }

  private rule(key: string, response: NuxtFakeRule, scope: Rule["scope"]): Rule {
    const match = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|\*) (https?:\/\/[^\s]+)$/.exec(key);
    if (!match) throw new Error('Rehearsal Nuxt fakes require a method and absolute URL, such as "GET https://example.test/feed".');
    const [, method, url] = match;
    const escapePattern = (part: string) => part.split(/(\*)/).map((chunk) => chunk === "*" ? ".*" : chunk.replace(/[|\\{}()[\]^$+?.]/g, "\\$&")).join("");
    const root = /^(https?:\/\/[^/?#]+)(.*)$/.exec(url);
    const pattern = root && !root[2].startsWith("/")
      ? escapePattern(root[1]) + "/?" + escapePattern(root[2])
      : escapePattern(url);
    let calls = 0;
    const sequence: readonly NuxtFakeResponse[] = typeof response === "function" ? [] :
      typeof response !== "symbol" && "length" in response ? response : [response];
    if (!sequence.length && typeof response !== "function") throw new Error("Rehearsal Nuxt fake sequences cannot be empty.");
    return {
      scope, method, url: new RegExp("^" + pattern + "$"), includesQuery: url.includes("?"), needsBody: typeof response === "function",
      handler: typeof response === "function" ? response : () => sequence[Math.min(calls++, sequence.length - 1)]!,
    };
  }

  private match(method: string, url: URL, ssr = false) {
    return this.rules.find((rule) =>
      (!ssr || rule.scope === "both") && (rule.method === "*" || rule.method === method) &&
      rule.url.test(url.origin + url.pathname + (rule.includesQuery ? url.search : "")),
    );
  }

  private async resolve(rule: Rule, request: Request) {
    const reply = await rule.handler(request);
    if (reply === passthrough) return null;
    return encodeRouteResponse(reply);
  }

  private async startSSR() {
    await checkNuxtRelay(this.frontend, fetch, this.base);
    return this.bridge.register(async (request) => {
      const rule = this.match(request.method, new URL(request.url), true);
      return rule ? this.resolve(rule, request) : null;
    }, ({ method, url }) => this.match(method, new URL(url), true)?.needsBody === true);
  }

  private intercept = async (route: Route, request: BrowserRequest) => {
    const url = new URL(request.url());
    const rule = this.match(request.method(), url);
    if (rule) {
      const input = new Headers(await request.allHeaders());
      input.delete(fakeBridgeHeader);
      input.delete(markerHeader);
      input.delete(capabilityHeader);
      const body = request.postDataBuffer();
      const reply = await this.resolve(rule, new Request(url, {
        method: request.method(), headers: input, body: body ? Uint8Array.from(body) : undefined,
      }));
      if (reply) {
        if (reply.delay) await wait(reply.delay);
        if (reply.networkError) return route.abort();
        const { status, headers: responseHeaders, body } = mockResponse(reply);
        return route.fulfill({ status, headers: Object.fromEntries(responseHeaders), body });
      }
    }
    if (url.origin !== this.frontend.origin || !this.rules.some(({ scope }) => scope === "both") || !request.isNavigationRequest() ||
      request.resourceType() !== "document") return route.fallback();
    const headers = new Headers(await request.allHeaders());
    const { port, token, id } = await this.connection!;
    headers.set(fakeBridgeHeader, [port, token, id].join("."));
    const response = await route.fetch({ headers: Object.fromEntries(headers), maxRedirects: 0 });
    try {
      await route.fulfill({ response });
    } finally {
      await response.dispose();
    }
  };
}
