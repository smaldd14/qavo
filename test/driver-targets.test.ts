import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import type { Element, Snapshot } from "../src/browser/snapshot.ts";
import { home, indexOf, qavo, server, setupQavo, type Json } from "./qavo.ts";

setupQavo();

const driver = (name: string) => {
  const run = async (args: string[], cwd?: string) => (await qavo(args, { QAVO_DRIVER: name }, cwd)).json as Json;
  const state = async () => (await run(["snapshot"])) as unknown as Snapshot;
  const at = async (element: string) => String(indexOf(await state(), element));
  return { run, state, at };
};
const byName = (state: Snapshot, name: string) => state.elements.filter((e) => e.name === name);
const failed = (code: string) => ({ ok: false, error: { code } });

describe("qavo browser upload", { timeout: 60_000 }, () => {
  const { run, state, at } = driver("upload");
  let uploads: string;

  beforeAll(async () => {
    uploads = join(home, "uploads");
    await mkdir(join(uploads, "sub"), { recursive: true });
    await writeFile(join(uploads, "a.txt"), "hello");
    await writeFile(join(uploads, "sub", "b.txt"), "content-of-b");
    await writeFile(join(uploads, "..c.txt"), "c");
    await writeFile(join(home, "secret.txt"), "top secret");
    await symlink(join(home, "secret.txt"), join(uploads, "link.txt"));
    await symlink(home, join(uploads, "out"));
    expect((await run(["start", `${server.url}/upload.html`, "--upload-dir", uploads])).ok).toBe(true);
  });

  test("lists a visible file input, and the label of a hidden one, for UPLOAD only", async () => {
    const { elements } = await state();
    expect(elements.map(({ name, role, operations }) => [name, role, operations[0]])).toEqual([
      ["Invoice", "button", "UPLOAD"],
      ["Upload photo", "button", "UPLOAD"],
      ["Attach file", "button", "CLICK"],
      ["Documents", "button", "UPLOAD"],
      ["Does nothing", "button", "CLICK"],
    ]);
    expect(elements[0]).toMatchObject({ testId: "invoice-input", id: "invoice", inputType: "file", value: "" });
  });

  test("uploads to a native input, a label, and a button, with a path relative to the caller", async () => {
    for (const name of ["Invoice", "Upload photo", "Attach file"]) {
      await run(["open", "/upload.html"]);
      const result = await run(["upload", await at(name), "a.txt"], uploads);
      expect(result).toMatchObject({ ok: true, target: { name }, uploaded: [{ name: "a.txt", bytes: 5 }], changes: { added: ["Got a.txt (5)"] } });
      expect(result).not.toHaveProperty("fileChooser");
      expect(JSON.stringify(result)).not.toContain("hello");
    }
    await run(["open", "/upload.html"]);
    expect(await run(["upload", await at("Invoice"), join(uploads, "..c.txt")])).toMatchObject({ target: { after: { value: "..c.txt" } } });
  });

  test("several files need a chooser that takes several", async () => {
    await run(["open", "/upload.html"]);
    const files = ["a.txt", "sub/b.txt"];
    const refused = await run(["upload", await at("Upload photo"), ...files], uploads);
    expect(refused).toMatchObject(failed("too_many_files"));
    expect(refused.error!.hint).toContain("The click did happen");
    expect((await state()).text).toContain("No file");
    expect(await run(["upload", await at("Documents"), ...files], uploads)).toMatchObject({
      uploaded: [{ name: "a.txt", bytes: 5 }, { name: "b.txt", bytes: 12 }],
      changes: { added: ["Got a.txt (5), Got b.txt (12)"] },
    });
  });

  test("a plain click reports the file chooser that it opened", async () => {
    await run(["open", "/upload.html"]);
    expect(await run(["click", await at("Attach file")])).toMatchObject({ ok: true, fileChooser: { multiple: false } });
    expect(await run(["click", await at("Documents")])).toMatchObject({ fileChooser: { multiple: true } });
    expect(await run(["click", await at("Does nothing")])).not.toHaveProperty("fileChooser");
  });

  test("a click that opens no chooser fails, and says that the click happened", async () => {
    const result = await run(["upload", await at("Does nothing"), "a.txt"], uploads);
    expect(result).toMatchObject(failed("no_file_chooser"));
    expect(result.error!.hint).toContain("The click did happen");
  });

  test("a file outside the folder or a missing file is refused before any input, also with --dry-run", async () => {
    await run(["open", "/upload.html"]);
    const index = await at("Attach file");
    const cursor = (await run(["console"])).cursor;
    for (const file of ["../secret.txt", join(home, "secret.txt"), "link.txt", "out/secret.txt", "missing.txt", "sub"]) {
      expect(await run(["upload", index, "a.txt", file], uploads), file).toMatchObject(failed("bad_file"));
      expect(await run(["upload", index, file, "--dry-run"], uploads), file).toMatchObject(failed("bad_file"));
    }
    expect(await run(["upload", index, "a.txt", "--dry-run"], uploads)).toMatchObject({ dryRun: true, wouldAct: "UPLOAD" });
    expect(await run(["network", "--since", String(cursor)])).toMatchObject({ requests: [] });
    expect((await state()).text).toContain("No file");
    expect(await run(["click", index, "--dry-run"])).toMatchObject({ ok: true });
  });

  test("without --upload-dir, upload is refused; a folder that does not exist is a usage error", async () => {
    const plain = driver("no-dir");
    await plain.run(["start", `${server.url}/upload.html`]);
    expect(await plain.run(["upload", await plain.at("Invoice"), join(uploads, "a.txt")])).toMatchObject(failed("no_upload_dir"));
    expect((await plain.state()).text).toContain("No file");
    expect(await driver("bad-dir").run(["start", `${server.url}/upload.html`, "--upload-dir", join(home, "nope")])).toMatchObject(failed("usage"));
  });
});

describe("qavo browser hover", { timeout: 60_000 }, () => {
  const { run, state, at } = driver("hover");
  const open = () => run(["open", "/hover.html"]);

  beforeAll(async () => {
    expect((await run(["start", `${server.url}/hover.html`])).ok).toBe(true);
  });

  test("lists controls that only opacity hides for HOVER, and they are not covered or waited for", async () => {
    const snapshot = await state();
    expect(snapshot.elements.map(({ name, operations }) => [name, ...operations])).toEqual([
      ["Change photo", "HOVER"],
      ["Archive", "HOVER"],
      ["New avatar", "HOVER"],
    ]);
    expect(snapshot).not.toHaveProperty("covered");
    expect(await run(["wait", "element", "button", "Change photo", "--timeout", "200"])).toMatchObject(failed("wait_timeout"));
    expect(await run(["wait", "gone", "button", "Change photo", "--timeout", "200"])).toMatchObject({ ok: true });
    const index = String(snapshot.elements[0]!.index);
    expect(await run(["click", index])).toMatchObject({ ok: false, error: { reason: "hidden", hint: expect.stringContaining("qavo browser hover") } });
  });

  test("after hover the control has its normal operations and the same index", async () => {
    const index = await at("Change photo");
    expect(await run(["hover", index, "--dry-run"])).toMatchObject({ dryRun: true, wouldAct: "HOVER" });
    expect((await state()).elements[0]!.operations).toEqual(["HOVER"]);
    expect(await run(["hover", index])).toMatchObject({ ok: true, pageChanged: true, target: { name: "Change photo" } });
    expect((await state()).elements[0]).toMatchObject({ index: Number(index), operations: ["CLICK"] });
    expect(await run(["click", index])).toMatchObject({ changes: { added: ["Photo changed"] } });
  });

  test("hover works when an ancestor has the opacity, and shows a file label for upload", async () => {
    await open();
    await run(["hover", await at("Archive")]);
    expect(await run(["click", await at("Archive")])).toMatchObject({ changes: { added: ["Archived"] } });
    await run(["hover", await at("New avatar")]);
    expect(byName(await state(), "New avatar")[0]!.operations).toEqual(["UPLOAD"]);
  });

  test("a tooltip that repeats a page line counts as a change, and closes when the mouse goes to another element", async () => {
    for (const command of ["hover", "click"]) {
      await run(["open", "/tooltip.html"]);
      expect(await run(["hover", await at("Runs")])).toMatchObject({ ok: true, pageChanged: true });
      expect((await state()).text).toBe("Runs\nExport\nRuns");
      expect(await run([command, await at("Export")])).toMatchObject({ ok: true, pageChanged: true });
      expect((await state()).text).toBe("Runs\nExport");
    }
  });
});

describe("qavo browser hints", { timeout: 60_000 }, () => {
  const { run, state } = driver("hints");
  const hints = ({ name, nth, of, testId, id, inputType }: Element) => ({ name, nth, of, testId, id, inputType });

  beforeAll(async () => {
    expect((await run(["start", `${server.url}/hints.html`])).ok).toBe(true);
  });

  test("tells apart elements with the same name, and counts a covered one", async () => {
    const { elements } = await state();
    expect(elements.map(hints)).toEqual([
      { name: "Edit", nth: 2, of: 3, testId: "second-edit" },
      { name: "Edit", nth: 3, of: 3, id: "third" },
      { name: "Remove" },
      { name: "Remove" },
      { name: "Docs", id: "docs" },
      { name: "Long link" },
      { name: "Email", inputType: "email" },
      { name: "Name" },
      { name: "City" },
    ]);
    expect(elements.find((e) => e.name === "Docs")!.href).toBe(`${server.url}/child.html?page=1`);
    expect(elements.find((e) => e.name === "Long link")!.href).toHaveLength(200);
    await run(["eval", "document.getElementById('toast').remove()"]);
    expect(byName(await state(), "Edit").map(({ nth }) => nth)).toEqual([1, 2, 3]);
  });

  test("a change to a hint alone does not make an action stale", async () => {
    const before = await state();
    const changed = await run(["eval", "(() => { const e = document.getElementById('third'); e.id = 'renamed'; e.dataset.testid = 'x'; })()"]);
    expect(changed).toMatchObject({ pageChanged: false });
    const index = String(byName(before, "Edit").at(-1)!.index);
    expect(await run(["click", index, "--fp", before.fingerprint])).toMatchObject({ ok: true });
  });
});

describe("qavo browser permissions and viewport", { timeout: 60_000 }, () => {
  const press = async (app: ReturnType<typeof driver>, name: string) => app.run(["click", await app.at(name)]);
  const url = () => `${server.url}/permissions.html`;

  test("without a grant, the app gets denied, and the viewport is 1280x800", async () => {
    const app = driver("denied");
    await app.run(["start", url()]);
    expect(await press(app, "Locate")).toMatchObject({ changes: { added: ["Location denied"] } });
    expect(await press(app, "Paste")).toMatchObject({ changes: { added: ["Paste denied"] } });
    expect(await app.run(["status"])).toMatchObject({ viewport: { width: 1280, height: 800 } });
    expect(await app.run(["eval", "[innerWidth, innerHeight]"])).toMatchObject({ value: [1280, 800] });
  });

  test("--geolocation, --permission, and --viewport set up the browser", async () => {
    const app = driver("granted");
    await app.run(["start", url(), "--geolocation=-33.87,151.21", "--permission", "clipboard-read", "--permission", "clipboard-write", "--viewport", "390x844"]);
    expect(await press(app, "Locate")).toMatchObject({ changes: { added: ["At -33.87, 151.21"] } });
    expect(await press(app, "Copy")).toMatchObject({ changes: { added: ["Copied"] } });
    expect(await press(app, "Paste")).toMatchObject({ changes: { added: ["Pasted qavo-probe"] } });
    expect(await app.run(["status"])).toMatchObject({ viewport: { width: 390, height: 844 } });
    expect(await app.run(["eval", "[innerWidth, innerHeight]"])).toMatchObject({ value: [390, 844] });
  });

  test("bad values are usage errors", async () => {
    const app = driver("bad");
    const bad = [
      ["--permission", "camera"], ["--permission", "geolocation"], ["--geolocation=91,0"], ["--geolocation=0,181"], ["--geolocation=1"],
      ["--geolocation=1,"], ["--geolocation=a,b"], ["--viewport", "wide"], ["--viewport", "10x800"], ["--viewport", "1280x99999"],
    ];
    for (const options of bad) expect(await app.run(["start", url(), ...options]), options.join(" ")).toMatchObject(failed("usage"));
  });
});
