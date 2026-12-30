import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, test } from "vitest";
import type { Snapshot } from "../src/browser/snapshot.ts";
import { indexOf, qavo, server, setupQavo, type Json } from "./qavo.ts";

setupQavo();

describe("qavo browser effects, waits, and redaction", { timeout: 60_000 }, () => {
  const run = async (args: string[], env: Record<string, string> = {}) => (await qavo(args, { QAVO_DRIVER: "effects", ...env })).json as Json;
  const state = async () => (await run(["snapshot"])) as unknown as Snapshot;
  const click = async (name: string, ...options: string[]) => run(["click", String(indexOf(await state(), name)), ...options]);
  const openEffects = () => run(["open", "/effects.html"]);

  beforeAll(async () => {
    expect((await run(["start", `${server.url}/effects.html`])).ok).toBe(true);
  });

  test("a dialog is dismissed and reported; --accept-dialogs accepts it for that action only", async () => {
    expect(await click("Delete order")).toMatchObject({
      dialogs: [{ type: "confirm", message: "Delete the order?", response: "dismissed" }],
      changes: { added: ["Order kept"] },
    });
    expect(await click("Delete order", "--accept-dialogs")).toMatchObject({
      dialogs: [{ response: "accepted" }],
      changes: { added: ["Order deleted"] },
    });
    expect(await click("Rename", "--accept-dialogs")).toMatchObject({ changes: { added: ["Name: Draft"] } });
    expect(await click("Rename")).toMatchObject({ dialogs: [{ type: "prompt", response: "dismissed" }] });
    const quiet = await click("Second tab");
    expect(quiet).not.toHaveProperty("dialogs");
    expect(quiet).not.toHaveProperty("popups");
    expect(quiet).not.toHaveProperty("downloads");
    expect(quiet).not.toHaveProperty("settled");
  });

  test("press reports and accepts dialogs, and beforeunload is always accepted", async () => {
    await openEffects();
    await click("Delete order");
    expect(await run(["press", "Enter", "--accept-dialogs"])).toMatchObject({ dialogs: [{ response: "accepted" }], changes: { added: ["Order deleted"] } });
    await click("Guard the page");
    expect(await click("Go to form")).toMatchObject({ url: `${server.url}/form.html`, dialogs: [{ type: "beforeunload", response: "accepted" }] });
  });

  test("target.after is null after a new document, and kept after pushState", async () => {
    await openEffects();
    expect(await click("Second tab")).toMatchObject({ url: `${server.url}/effects.html?tab=2`, target: { after: { pressed: true } } });
    await openEffects();
    expect(await click("Go to form")).toMatchObject({ url: `${server.url}/form.html`, target: { after: null } });
  });

  test("a popup is reported, and the driver stays on its page", async () => {
    await openEffects();
    expect(await click("Open help")).toMatchObject({ url: `${server.url}/effects.html`, popups: [{ url: `${server.url}/child.html` }] });
    expect(await click("Open with opener")).toMatchObject({ popups: [{ url: `${server.url}/child.html` }] });
    expect(await run(["eval", "window.child.closed"])).toMatchObject({ value: false });
  });

  test("a popup to a host outside allowHosts gets no request", async () => {
    await openEffects();
    const wanted = `${server.url.replace("127.0.0.1", "localhost")}/child.html`;
    for (const name of ["Open other host", "Script other host"]) {
      expect(await click(name)).toMatchObject({ url: `${server.url}/effects.html`, popups: [{ url: wanted, blocked: true }] });
    }
    expect(server.hosts.filter((host) => host.startsWith("localhost"))).toEqual([]);
  });

  test("a popup that never loads is pending, and does not slow the next command", async () => {
    await openEffects();
    expect(await click("Open a hung page")).toMatchObject({ settled: false, popups: [{ url: `${server.url}/hang`, pending: true }] });
    expect(await run(["wait-settle"])).toMatchObject({ settled: true });
  });

  test("a download is reported with its file, also from a slow server, a new tab, or open", async () => {
    await openEffects();
    const clicked = await click("Download report");
    expect(clicked).toMatchObject({ downloads: [{ name: "report.csv", bytes: 14 }] });
    expect(await readFile((clicked.downloads as { path: string }[])[0]!.path, "utf8")).toBe("id,total\n1,20\n");
    expect(await click("Export slowly")).toMatchObject({ downloads: [{ name: "export.csv", bytes: 14 }] });
    expect(await click("Download in new tab")).toMatchObject({ downloads: [{ name: "tab.csv", bytes: 14 }] });
    expect(await run(["open", "/attachment/opened.csv"])).toMatchObject({ ok: true, url: `${server.url}/effects.html`, downloads: [{ name: "opened.csv" }] });
  });

  test("a value typed from --env is hidden in each reply, also in errors", async () => {
    await openEffects();
    const env = { QAVO_TEST_TOKEN: "tok-s3cret-77" };
    const note = indexOf(await state(), "Note");
    const replies = [
      await run(["type", String(note), "--env", "QAVO_TEST_TOKEN"], env),
      await run(["snapshot"]),
      await click("Note"),
      await click("Show note"),
      await run(["wait", "text", "tok-s3cret-77", "--timeout", "100"]),
    ];
    for (const reply of replies) expect(JSON.stringify(reply)).not.toContain("tok-s3cret-77");
    expect((replies[1] as unknown as Snapshot).elements).toContainEqual(expect.objectContaining({ name: "Note", value: "***" }));
    expect(replies[2]).toMatchObject({ target: { after: { value: "***" } } });
    expect(replies[3]).toMatchObject({ dialogs: [{ message: "Saved note: ***" }] });
    expect(replies[4]).toMatchObject({ error: { code: "wait_timeout" } });
  });

  test("wait goes through a navigation and a skeleton to the data", async () => {
    await run(["eval", "setTimeout(() => location.assign('/spa.html'), 500)"]);
    const waited = await run(["wait", "element", "button", "Save and next"]);
    expect(waited).toMatchObject({ ok: true, url: `${server.url}/spa.html`, settled: true, elements: 3 });
    expect(waited.waitedMs).toBeGreaterThan(0);
    expect(await run(["wait", "text", "2 left"])).toMatchObject({ ok: true });
    expect(await run(["click", "3"])).toMatchObject({ ok: true, changes: { added: ["1 left", "21 Aberdeen Ave"] } });

    await run(["open", "/spa.html"]);
    expect(await run(["wait-settle"])).toMatchObject({ settled: true });
    expect(await run(["wait-settle", "--timeout", "1"])).toMatchObject({ ok: true, settled: false });
  });

  test("wait text reads the full visible text, and wait element and gone read each control", async () => {
    await run(["open", "/wait.html"]);
    const wait = (...args: string[]) => run(["wait", ...args, "--timeout", "300"]);
    const timedOut = { ok: false, error: { code: "wait_timeout" } };
    expect(await wait("text", "Order saved today")).toMatchObject({ ok: true });
    expect(await wait("text", "order saved")).toMatchObject(timedOut);
    expect(await wait("no-text", "Secret draft")).toMatchObject({ ok: true });
    expect(await wait("text", "End of the long page")).toMatchObject({ ok: true });
    expect(await wait("no-text", "End of the long page")).toMatchObject(timedOut);
    expect(await wait("element", "button", "Item 300")).toMatchObject({ ok: true });
    expect(await wait("gone", "button", "Item 300")).toMatchObject(timedOut);
    expect(await wait("gone", "button", "Item 301")).toMatchObject({ ok: true });
    expect(await wait("element", "button", "Under the veil")).toMatchObject(timedOut);
    expect(await wait("gone", "button", "Under the veil")).toMatchObject(timedOut);
    expect(await wait("gone", "heading", "Order")).toMatchObject({ error: { code: "usage" } });
    expect(await wait("text")).toMatchObject({ error: { code: "usage" } });
    expect(await run(["wait-settle", "--timeout", "60001"])).toMatchObject({ error: { code: "usage" } });
  });

  test("wait no-text waits for a toast to go", async () => {
    expect(await click("Copy link")).toMatchObject({ changes: { added: expect.arrayContaining(["Link copied"]) } });
    const waited = await run(["wait", "no-text", "Link copied"]);
    expect(waited).toMatchObject({ ok: true });
    expect(waited.waitedMs).toBeGreaterThan(500);
  });

  test("a result says when the page did not settle", async () => {
    expect(await click("Start ticker")).toMatchObject({ ok: true, settled: false });
  });
});
