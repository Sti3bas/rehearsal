import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { withWorkerSlot } from "../src/transport.js";

let root: string;
const run = randomBytes(12).toString("hex");

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rehearsal-slots-"));
  await mkdir(join(root, ".rehearsal", "runs", run), { recursive: true });
  return () => rm(root, { recursive: true, force: true });
});

it("isolates overlapping Playwright workers with the same parallel index until teardown", async () => {
  await withWorkerSlot(root, run, 1, async (first) => {
    expect(first).toBe(1);
    await withWorkerSlot(root, run, 1, async (second) => {
      expect(second).not.toBe(first);
      expect(second).toBeGreaterThanOrEqual(1);
      expect(second).toBeLessThanOrEqual(64);
      await withWorkerSlot(root, run, 2, async (third) => {
        expect(third).toBe(2);
        expect(third).not.toBe(second);
      });
    });
    await withWorkerSlot(root, run, 1, async (replacement) => {
      expect(replacement).not.toBe(first);
    });
  });
});

it("releases the preferred slot when worker setup fails", async () => {
  const failure = new Error("setup failed");
  await expect(withWorkerSlot(root, run, 3, async () => { throw failure; })).rejects.toBe(failure);
  await withWorkerSlot(root, run, 3, async (slot) => {
    expect(slot).toBe(3);
  });
});

it("isolates workers using an explicit capability without a mounted Laravel root", async () => {
  const external = randomBytes(12).toString("hex");
  await withWorkerSlot(root, external, 1, async (first) => {
    await withWorkerSlot(root, external, 1, async (second) => {
      expect(second).not.toBe(first);
    });
  });
});

it("fails before reset when the run has no free slots", async () => {
  const directory = join(root, ".rehearsal", "runs", run);
  await Promise.all(Array.from({ length: 64 }, (_, index) => mkdir(join(directory, `worker-${index + 1}`))));
  await expect(withWorkerSlot(root, run, 1, async () => {})).rejects.toThrow("All 64 Rehearsal slots are in use");
});

it("preserves the original worker error if the launcher already removed the run", async () => {
  const failure = new Error("worker failed");
  await expect(withWorkerSlot(root, run, 1, async () => {
    await rm(join(root, ".rehearsal", "runs", run), { recursive: true });
    throw failure;
  })).rejects.toBe(failure);
});
