import { mkdir, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, reverbTest as test, type ReverbClientConfig } from "@sti3bas/rehearsal";

declare global {
  var __REHEARSAL_REVERB__: ReverbClientConfig;
  var rehearsalEvents: unknown[];
}

test("authorizes boot-registered private channels with the attempt's Reverb key", async ({ laravel, page }) => {
  const user = await laravel.factory("User").create();
  await laravel.login({ id: Number(user.id) });

  const authorize = (channel: string) => page.request.post("/broadcasting/auth", {
    data: { socket_id: "1.2", channel_name: channel },
    headers: { Accept: "application/json" },
  });
  const response = await authorize(`private-users.${user.id}`);
  expect(response.status()).toBe(200);
  await page.goto("/");
  const key = await page.evaluate(() => globalThis.__REHEARSAL_REVERB__.key);
  expect((await response.json()).auth).toMatch(new RegExp(`^${key}:[a-f0-9]{64}$`));
  expect((await authorize("private-users.999")).status()).toBe(403);
  expect((await authorize(`private-other.${user.id}`)).status()).toBe(403);
});

test("injects the attempt's Reverb settings into a managed secondary browser", async ({ laravel, newBrowser }) => {
  const { page } = await newBrowser({ page: true });
  await page.goto("/");
  const config = laravel.integrationMetadata("reverb");
  expect(config).toBeDefined();
  expect(await page.evaluate(() => globalThis.__REHEARSAL_REVERB__)).toEqual(config);
  expect(laravel.reverb.host).toBe(await page.evaluate(() => {
    const { host, port } = globalThis.__REHEARSAL_REVERB__;
    return host + ":" + port;
  }));
});

for (const name of ["Ada", "Grace", "Linus", "Margaret"]) {
  test("isolates identical Reverb channels for " + name, async ({ laravel, reverb, page }, info) => {
    expect(await reverb.subscribed("probe")).toBe(false);
    await page.goto("/");
    await page.evaluate(() => new Promise<void>((ready, fail) => {
      const { host, port, key, scheme } = globalThis.__REHEARSAL_REVERB__;
      const socket = new WebSocket(`${scheme}://${host}:${port}/app/${key}?protocol=7&client=js&version=8.4.0`);
      globalThis.rehearsalEvents = [];
      socket.onerror = () => fail(new Error("Reverb WebSocket error"));
      socket.onmessage = ({ data }) => {
        const message = JSON.parse(data);
        if (message.event === "pusher:connection_established") {
          socket.send(JSON.stringify({ event: "pusher:subscribe", data: { channel: "probe" } }));
        } else if (message.event === "pusher_internal:subscription_succeeded") {
          ready();
        } else if (message.event === "ping") {
          globalThis.rehearsalEvents.push(JSON.parse(message.data));
        } else if (message.event === "pusher:error") {
          fail(new Error("Reverb refused the subscription"));
        }
      };
    }));
    const barrier = resolve(info.project.outputDir, "reverb-barrier");
    await mkdir(barrier, { recursive: true });
    await writeFile(resolve(barrier, "open-" + info.parallelIndex), name);
    await expect.poll(async () => (await readdir(barrier)).filter((file) => file.startsWith("open-")).length).toBe(4);
    await reverb.waitForSubscriber("probe");
    await laravel.reverb.waitForChannel("probe");
    const payload = { value: name, empty: {}, numeric: { 0: name }, list: [name] };
    await reverb.broadcast("probe", "ping", payload);
    await writeFile(resolve(barrier, "sent-" + info.parallelIndex), name);
    await expect.poll(async () => (await readdir(barrier)).filter((file) => file.startsWith("sent-")).length).toBe(4);
    await expect.poll(() => page.evaluate(() => globalThis.rehearsalEvents)).toEqual([payload]);
  });
}
