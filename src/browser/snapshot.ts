import { readFileSync } from "node:fs";
import type { Page, Request } from "playwright-core";

/** UPLOAD and HOVER are listed only on controls that accept nothing else. `qavo run` does not use them. */
export type Operation = "CLICK" | "TYPE_TEXT" | "SELECT" | "UPLOAD" | "HOVER";

export interface Element {
  index: number;
  role: string;
  name: string;
  value?: string;
  sensitive?: true;
  checked?: boolean | string;
  selected?: boolean | string;
  expanded?: boolean | string;
  pressed?: boolean | string;
  haspopup?: string;
  context?: string;
  operations: Operation[];
  options?: { value: string; label: string }[];
  /** Position and count among the elements with the same role, name, and context. */
  nth?: number;
  of?: number;
  testId?: string;
  id?: string;
  href?: string;
  inputType?: string;
}

export interface Snapshot {
  url: string;
  title: string;
  text: string;
  elements: Element[];
  omitted: number;
  /** Controls that another layer covers, and the layer that covers most of them. */
  covered?: { count: number; by: { tag: string; role?: string; text?: string } };
  scroll: { y: number; max: number };
  fingerprint: string;
  /** Present only when the page did not become quiet before the settle limit. */
  settled?: false;
}

export const PAGE_SCRIPT = readFileSync(new URL("./page.js", import.meta.url), "utf8");

const inFlight = new WeakMap<Page, Set<Request>>();

/** The frame of a request. Null for the first navigation of a new page, which has no frame yet. */
export function frameOf(request: Request) {
  try {
    return request.frame();
  } catch {
    return null;
  }
}

/**
 * Counts the page's open fetch and XHR requests, so that a snapshot can wait for app data. It also counts open
 * top-level navigations in each page of the context, so that a slow popup or download is part of the action. Call before goto.
 */
export function trackRequests(page: Page) {
  if (inFlight.has(page)) return;
  const open = new Set<Request>();
  inFlight.set(page, open);
  page.on("request", (request) => {
    if (["fetch", "xhr"].includes(request.resourceType())) open.add(request);
  });
  const context = page.context();
  context.on("request", (request) => {
    if (request.isNavigationRequest() && !frameOf(request)?.parentFrame()) open.add(request);
  });
  context.on("requestfinished", (request) => open.delete(request));
  context.on("requestfailed", (request) => open.delete(request));
}

const QUIET_MS = 250;
const SETTLE_LIMIT_MS = 5000;
const POLL_MS = 50;

/**
 * Reads the page after it is quiet: no open fetch or XHR, and the same controls and text for QUIET_MS.
 * An app that renders after load, then shows a skeleton while it fetches data, is read only after the data.
 * After `limitMs`, returns the last read with `settled: false`, for example on a page that polls forever.
 */
export async function settledSnapshot(page: Page, limitMs = SETTLE_LIMIT_MS): Promise<Snapshot> {
  const deadline = Date.now() + limitMs;
  let state = await snapshot(page);
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    await page.waitForTimeout(POLL_MS);
    const next = await snapshot(page);
    const changed = next.fingerprint !== state.fingerprint || next.text !== state.text;
    const loading = (inFlight.get(page)?.size ?? 0) > 0;
    state = next;
    if (changed || loading) quietSince = Date.now();
    else if (Date.now() - quietSince >= QUIET_MS) return state;
  }
  // A popup whose server does not answer must not slow each later command.
  const open = inFlight.get(page) ?? new Set();
  for (const request of open) if (request.isNavigationRequest() && frameOf(request)?.page() !== page) open.delete(request);
  return { ...state, settled: false };
}

const NAVIGATION_ERROR = /Execution context was destroyed|Cannot find context|navigat/i;

/** Reads the page. When a navigation replaces the document during the read, waits and reads the new page. */
export async function snapshot(page: Page): Promise<Snapshot> {
  for (let attempt = 1; ; attempt++) {
    try {
      await page.waitForLoadState("domcontentloaded");
      return await page.evaluate<Snapshot>(`${PAGE_SCRIPT}\nwindow.__qavo.snapshot()`);
    } catch (error) {
      if (attempt >= 5 || !(error instanceof Error) || !NAVIGATION_ERROR.test(error.message)) throw error;
      await page.waitForTimeout(100);
    }
  }
}

export type Condition = { kind: "text" | "no-text"; value: string } | { kind: "element" | "gone"; role: string; value: string };

/** Polls until the page meets the condition. Returns false after `timeoutMs`. A navigation does not stop the poll. */
export async function pollCondition(page: Page, condition: Condition, timeoutMs: number): Promise<boolean | "unknown_role"> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await page.waitForLoadState("domcontentloaded");
      const met = await page.evaluate<boolean | "unknown_role">(`${PAGE_SCRIPT}\nwindow.__qavo.check(${JSON.stringify(condition)})`);
      if (met) return met;
    } catch (error) {
      if (!(error instanceof Error) || !NAVIGATION_ERROR.test(error.message)) throw error;
    }
    if (Date.now() >= deadline) return false;
    await page.waitForTimeout(100);
  }
}

export async function currentFingerprint(page: Page): Promise<string> {
  return page.evaluate<string>(`${PAGE_SCRIPT}\nwindow.__qavo.fingerprint()`);
}

const CHANGE_LINES = 8;
const CHANGE_LINE_CHARS = 120;

/** The page text lines that are only in `before` (removed) and only in `after` (added). */
export function textChanges(before: string, after: string) {
  const beforeLines = new Set(before.split("\n"));
  const afterLines = new Set(after.split("\n"));
  const pick = (lines: Set<string>, other: Set<string>) =>
    [...lines].filter((line) => !other.has(line)).slice(0, CHANGE_LINES).map((line) => line.slice(0, CHANGE_LINE_CHARS));
  const removed = pick(beforeLines, afterLines);
  const added = pick(afterLines, beforeLines);
  return removed.length || added.length ? { removed, added } : undefined;
}
