import { existsSync } from "node:fs";
import { mkdir, readFile, rmdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const protocol = 2;
export const markerHeader = "X-Rehearsal-Attempt";
export const markerCookie = "rehearsal_attempt";
export const capabilityHeader = "X-Rehearsal-Capability";

export function privateLaunchPath(root: string, port: number) {
  return join(root, ".rehearsal", "launch-" + port + ".json");
}

export async function managedLaunch(root: string, port: number): Promise<{ run: string; capability: string }> {
  const path = privateLaunchPath(root, port);
  const info = await stat(path);
  if ((info.mode & 0o077) || !info.isFile() || info.uid !== process.getuid?.()) {
    throw new Error("Rehearsal launch record must be private and owned by this user.");
  }

  const launch = JSON.parse(await readFile(path, "utf8"));
  if (!/^[a-f0-9]{24}$/.test(launch.run) || !/^[a-f0-9]{64}$/.test(launch.capability)) {
    throw new Error("Invalid Rehearsal launch record.");
  }
  return launch;
}

const maxSlots = 64;

export async function withWorkerSlot(root: string, run: string, preferred: number, use: (slot: number) => Promise<void>) {
  if (typeof run !== "string" || !/^[a-f0-9]{24}$/.test(run)) throw new Error("Invalid Rehearsal run identity.");
  if (preferred > maxSlots) throw new Error(`Rehearsal supports at most ${maxSlots} workers per run.`);

  // Parallel indices are unique within one Playwright invocation, not across invocations.
  const directory = join(root, ".rehearsal", "runs", run);
  const prefix = existsSync(directory) ? join(directory, "worker-") : join(tmpdir(), `rehearsal-${run}-worker-`);
  const candidates = new Set([preferred, ...Array.from({ length: maxSlots }, (_, i) => maxSlots - i)]);
  for (const slot of candidates) {
    const path = prefix + slot;
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }

    try {
      return await use(slot);
    } finally {
      await rmdir(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
  throw new Error(`All ${maxSlots} Rehearsal slots are in use. Stop overlapping workers or start a separate run.`);
}

export function loopback(url: URL) {
  return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    && !url.username && !url.password;
}
