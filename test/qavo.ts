import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll } from "vitest";
import type { Snapshot } from "../src/browser/snapshot.ts";
import { serveFixtures } from "./serve.ts";

const BIN = new URL("../bin/qavo.js", import.meta.url).pathname;
export let home: string;
export let server: Awaited<ReturnType<typeof serveFixtures>>;

export type Json = Record<string, unknown> & { ok: boolean; error?: { code: string; reason?: string; hint?: string } };

/** Runs `qavo browser <args>` through the real binary and parses its one JSON line. */
export async function qavo(args: string[], env: Record<string, string> = {}, cwd?: string) {
  const { stdout, code } = await promisify(execFile)(process.execPath, [BIN, "browser", ...args], {
    cwd,
    env: { ...process.env, QAVO_HOME: home, ...env },
  }).then(({ stdout }) => ({ stdout, code: 0 }), (error: { stdout: string; code: number }) => ({ stdout: error.stdout, code: error.code }));
  return { code, json: JSON.parse(stdout) as Json };
}

export const snapshot = async () => (await qavo(["snapshot"])).json as unknown as Snapshot & { ok: true };
export const indexOf = (state: Snapshot, name: string) => state.elements.find((e) => e.name === name)!.index;

/** Gives a test file its own QAVO_HOME and fixture server, and stops its drivers at the end. */
export function setupQavo() {
  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "qavo-driver-"));
    server = await serveFixtures();
  });

  afterAll(async () => {
    for (const name of await readdir(join(home, "drivers")).catch(() => [])) await qavo(["stop", "--name", name]);
    await server?.close();
    await rm(home, { recursive: true, force: true });
  });
}
