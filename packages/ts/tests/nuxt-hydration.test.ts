import { EventEmitter } from "node:events";
import type { Page } from "@playwright/test";
import { expect, it, vi } from "vitest";
import { beginHydrationDiagnostics, collectHydrationWarnings, gotoNuxt, waitForNuxtHydration } from "../src/nuxt-hydration.js";

function fixture() {
  const events = new EventEmitter();
  const response = { status: () => 200 };
  const dispose = vi.fn();
  const goto = vi.fn().mockResolvedValue(response);
  const waitForFunction = vi.fn().mockResolvedValue({ dispose });
  const url = () => "https://user:pass@store.test/products?key=private#hidden";
  const evaluate = vi.fn().mockResolvedValue("isHydrating=true");
  const page = Object.assign(events, { goto, waitForFunction, url, evaluate }) as unknown as Page;
  return { events, page, response, dispose, goto, waitForFunction, url };
}

it("waits after DOM readiness and returns the navigation response", async () => {
  const { page, events, response, goto, waitForFunction, dispose } = fixture();
  expect(await gotoNuxt(page, "/store", { timeout: 500, hydrationTimeout: 250 })).toBe(response);
  expect(goto).toHaveBeenCalledWith("/store", { timeout: 500, waitUntil: "domcontentloaded" });
  expect(waitForFunction).toHaveBeenCalledAfter(goto);
  expect(waitForFunction).toHaveBeenCalledWith(expect.any(Function), undefined, { timeout: 250 });
  expect(dispose).toHaveBeenCalledOnce();
  expect(events.eventNames()).toEqual([]);
});

it("captures navigation failures before hydration and strips URL credentials and query values", async () => {
  const { events, page, goto, waitForFunction, url } = fixture();
  const timeout = Object.assign(new Error("timeout"), { name: "TimeoutError" });
  waitForFunction.mockRejectedValue(timeout);
  goto.mockImplementationOnce(async () => {
    const request = { method: () => "GET", url, failure: () => null };
    events.emit("requestfailed", request);
    events.emit("response", { status: () => 503, url, request: () => request });
    events.emit("pageerror", new Error(`failed ${url()}`));
    events.emit("console", { type: () => "error", text: () => "missing /client?token=private" });
  });
  const error = await gotoNuxt(page, "/").catch((cause: Error) => cause);
  expect(error).toMatchObject({ cause: timeout });
  const message = (error as Error).message;
  expect(message).toContain("15000ms for https://store.test/products.");
  expect(message).toContain("isHydrating=true");
  expect(message).toContain("Requests failed (1)");
  expect(message).toContain("503 GET https://store.test/products");
  expect(message).toContain("failed https://store.test/products");
  expect(message).toContain("missing /client");
  expect(message).not.toMatch(/private|user:pass|hidden/);
  expect(events.eventNames()).toEqual([]);
});

it("preserves navigation and page errors and cleans up owned listeners", async () => {
  const { events, page, goto, waitForFunction } = fixture();
  const closed = new Error("Page closed");
  goto.mockRejectedValue(closed);
  await expect(gotoNuxt(page, "/")).rejects.toBe(closed);
  expect(waitForFunction).not.toHaveBeenCalled();
  expect(events.eventNames()).toEqual([]);
  waitForFunction.mockRejectedValue(closed);
  await expect(waitForNuxtHydration(page)).rejects.toBe(closed);
  expect(events.eventNames()).toEqual([]);
});

it("keeps caller-owned listeners active and bounds distinct diagnostic entries", async () => {
  const { events, page } = fixture();
  const diagnostics = beginHydrationDiagnostics(page);
  await gotoNuxt(page, "/", { diagnostics });
  for (let i = 0; i < 50; i++) events.emit("pageerror", new Error(`error ${Math.floor(i / 2)}`));
  diagnostics.stop();
  expect(diagnostics.snapshot().pageErrors).toHaveLength(20);
  expect(diagnostics.snapshot().pageErrors.at(-1)).toBe("error 19");
  expect(events.eventNames()).toEqual([]);
});

it("collects hydration warnings and singles out DOM mismatches until stopped", () => {
  const { events, page } = fixture();
  const capture = collectHydrationWarnings(page);
  const warn = (text: string) => events.emit("console", { type: () => "warning", text: () => text });
  warn("unrelated");
  warn("Hydration completed with mismatches");
  warn("Hydration children mismatch");
  capture.stop();
  warn("Hydration node mismatch");
  expect(capture.warnings).toHaveLength(2);
  expect(capture.nodeMismatches()).toEqual(["Hydration children mismatch"]);
  expect(events.eventNames()).toEqual([]);
});

it("rejects invalid hydration timeouts before navigation", async () => {
  const { events, page, goto } = fixture();
  for (const hydrationTimeout of [0, -1, 0.5, Infinity]) {
    await expect(gotoNuxt(page, "/", { hydrationTimeout })).rejects.toThrow("positive integer");
  }
  expect(goto).not.toHaveBeenCalled();
  expect(events.eventNames()).toEqual([]);
});
