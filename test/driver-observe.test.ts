import { beforeAll, describe, expect, test } from "vitest";
import type { Snapshot } from "../src/browser/snapshot.ts";
import { indexOf, qavo, server, setupQavo, type Json } from "./qavo.ts";

setupQavo();

type NetworkEntry = { id: number; method: string; url: string; status?: number; failure?: string };

describe("qavo browser network, console, and eval", { timeout: 60_000 }, () => {
  const observe = async (args: string[], env: Record<string, string> = {}) => (await qavo(args, { QAVO_DRIVER: "observe", ...env })).json as Json;
  const clickNamed = async (name: string) => observe(["click", String(indexOf(await snapshot(), name))]);
  const snapshot = async () => (await observe(["snapshot"])) as unknown as Snapshot;

  beforeAll(async () => {
    expect((await observe(["start", `${server.url}/api.html`])).ok).toBe(true);
  });

  test("an action result counts its requests, and network shows the calls with status", async () => {
    await observe(["type", String(indexOf(await snapshot(), "Note")), "rush order"]);
    const saved = await clickNamed("Save");
    expect(saved).toMatchObject({ ok: true, network: { requests: 1, failed: [] }, console: { errors: 0 } });

    const network = await observe(["network", "--last-action"]);
    const calls = network.requests as NetworkEntry[];
    expect(calls).toEqual([expect.objectContaining({ method: "POST", url: `${server.url}/api/echo`, status: 200 })]);

    const detail = await observe(["network", String(calls[0]!.id)]);
    expect(detail).toMatchObject({ ok: true, request: { method: "POST", status: 200, requestBody: '{"note":"rush order"}' } });
    expect(String((detail.request as Record<string, unknown>).responseBody)).toContain("rush order");
    expect(JSON.stringify(detail)).not.toContain("header-token");
  });

  test("a failed call and a console error show in the action result", async () => {
    const broken = await clickNamed("Save to broken API");
    expect(broken).toMatchObject({
      ok: true,
      network: { failed: [expect.objectContaining({ method: "POST", url: `${server.url}/api/fail`, status: 500 })] },
      console: { errors: 1, messages: [expect.objectContaining({ level: "error", text: "Save failed: Database is down" })] },
    });
    expect((await observe(["network", "--failed"])).requests).toHaveLength(1);
  });

  test("an uncaught page error shows in the action result and in console", async () => {
    const crashed = await clickNamed("Crash");
    expect(crashed).toMatchObject({ console: { errors: 1, messages: [expect.objectContaining({ level: "pageerror", text: expect.stringContaining("Cannot read the order total") })] } });

    const errors = await observe(["console", "--level", "error"]);
    expect((errors.messages as { level: string }[]).map((m) => m.level)).toEqual(["error", "pageerror"]);
    const all = await observe(["console"]);
    expect(all.messages).toContainEqual(expect.objectContaining({ level: "log", text: "Orders page ready" }));
  });

  test("eval returns a JSON value and does not count as an action", async () => {
    expect(await observe(["eval", "document.title"])).toMatchObject({ ok: true, value: "Orders", pageChanged: false });
    expect(await observe(["eval", "[...document.querySelectorAll('button')].map((b) => b.textContent)"])).toMatchObject({
      value: ["Save", "Save to broken API", "Crash", "Log in", "Search and cancel"],
    });
    expect(await observe(["eval", "document.querySelector('h1')"])).toMatchObject({ value: "<h1>" });

    const bad = await observe(["eval", "let x = 1; x"]);
    expect(bad).toMatchObject({ ok: false, error: { code: "eval_failed" } });
    expect(bad.error!.hint).toContain("=>");
  });

  test("an eval that changes the page says so, and the next action must snapshot again", async () => {
    const state = await snapshot();
    const changed = await observe(["eval", "document.getElementById('note').value = 'set by eval'"]);
    expect(changed).toMatchObject({ ok: true, pageChanged: true });
    expect(String(changed.warning)).toContain("snapshot");
    const refused = await observe(["click", String(indexOf(state, "Save"))]);
    expect(refused).toMatchObject({ ok: false, error: { code: "refused", reason: "stale" } });
  });

  test("a secret typed from --env is hidden in network bodies and eval output", async () => {
    const env = { QAVO_TEST_PASSWORD: "pw-s3cret-42" };
    await observe(["type", String(indexOf(await snapshot(), "Password")), "--env", "QAVO_TEST_PASSWORD"], env);
    await clickNamed("Log in");
    const [login] = (await observe(["network", "--last-action"])).requests as NetworkEntry[];
    const detail = await observe(["network", String(login!.id)]);
    expect(JSON.stringify(detail)).toContain("***");
    expect(JSON.stringify(detail)).not.toContain("pw-s3cret-42");
    expect(await observe(["eval", "document.getElementById('pw').value"])).toMatchObject({ value: "***" });
  });

  test("a request that the app cancels is aborted, not failed", async () => {
    const canceled = await clickNamed("Search and cancel");
    expect(canceled).toMatchObject({ ok: true, network: { aborted: 1, failed: [] } });
    const [search] = (await observe(["network", "--last-action"])).requests as NetworkEntry[];
    expect(search).toMatchObject({ url: `${server.url}/slow/queue.json`, failure: "net::ERR_ABORTED" });
    expect((await observe(["network", "--failed", "--last-action"])).requests).toEqual([]);
  });

  test("a click reports the target's state after the action", async () => {
    await observe(["open", "/form.html"]);
    const clicked = await clickNamed("Send me the newsletter");
    expect(clicked).toMatchObject({ ok: true, target: { name: "Send me the newsletter", after: { checked: true } } });
  });

  test("hundreds of static requests do not push the app's requests out", async () => {
    await observe(["open", "/assets.html"]);
    await clickNamed("Load report");
    const urls = ((await observe(["network", "--limit", "1000"])).requests as NetworkEntry[]).map((entry) => entry.url);
    expect(urls).toContain(`${server.url}/api.html`);
    expect(urls).toContain(`${server.url}/assets.html`);
    expect(urls.filter((url) => url.includes("/asset/"))).toEqual([]);
    const all = (await observe(["network", "--all", "--limit", "1000"])).requests as NetworkEntry[];
    expect(all.filter((entry) => entry.url.includes("/asset/")).length).toBeGreaterThan(400);
  });

  test("a snapshot names the layer that covers the controls, and closing it counts as a change", async () => {
    await observe(["open", "/overlay.html"]);
    const covered = await snapshot();
    expect(covered.elements).toEqual([]);
    expect(covered.covered).toMatchObject({ count: 1, by: { tag: "error-overlay", text: "Build failed: missing export 'total' in invoice.ts" } });

    const closed = await observe(["press", "Escape"]);
    expect(closed).toMatchObject({ ok: true, pageChanged: true, elements: 1 });
    expect(closed.covered).toBeUndefined();
  });

  test("network with an unknown id says how to list the ids", async () => {
    const missing = await observe(["network", "99999"]);
    expect(missing).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(missing.error!.hint).toContain("qavo browser network");
  });
});
