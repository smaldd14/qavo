import { stat } from "node:fs/promises";
import type { ConsoleMessage, Download, Page, Request } from "playwright-core";
import { frameOf } from "../browser/snapshot.ts";

const KEEP = 500;
const FAILED_IN_SUMMARY = 5;
const MESSAGES_IN_SUMMARY = 3;
const TEXT_CHARS = 500;
const URL_CHARS = 300;
const BODY_CHARS = 4000;
const DOWNLOAD_WAIT_MS = 2000;
/** Static files are left out of counts and lists unless they fail or `all` is set. */
const APP_TYPES = new Set(["document", "fetch", "xhr", "websocket", "eventsource"]);
const TEXT_CONTENT = /json|text\/|javascript|xml|x-www-form-urlencoded|graphql/;

export type NetworkEntry = {
  id: number;
  method: string;
  url: string;
  type: string;
  status?: number;
  failure?: string;
  durationMs?: number;
};

export type ConsoleEntry = { id: number; level: string; text: string; location?: string };

/** The browser cancels a request when the page navigates or the app aborts it, for example a query on unmount. That is not a failure. */
const ABORTED = "net::ERR_ABORTED";
const isFailed = (entry: NetworkEntry) => (entry.failure !== undefined && entry.failure !== ABORTED) || (entry.status ?? 0) >= 400;

type DialogEntry = { id: number; type: string; message: string; response: "accepted" | "dismissed" };
/** A popup has a page. A navigation that allowHosts blocked in a popup has only its URL. */
type PopupEntry = { id: number; popup?: Page; blockedUrl?: string };
type PopupReport = { url: string; blocked?: true; pending?: true };

/**
 * Records the page's requests, console messages, uncaught errors, dialogs, popups, downloads, and file choosers,
 * with one id sequence for all.
 * Each secret added with `addSecret` is replaced by *** in all output, because a model reads it.
 */
export function observe(page: Page) {
  let lastId = 0;
  // Two lists, so that the hundreds of modules that a dev server serves cannot push the app's calls out.
  const requests: NetworkEntry[] = [];
  const assets: NetworkEntry[] = [];
  const handles = new Map<number, Request>();
  const entries = new Map<Request, NetworkEntry & { startedAt: number }>();
  const messages: ConsoleEntry[] = [];
  const secrets = new Set<string>();
  const dialogs: DialogEntry[] = [];
  const popups: PopupEntry[] = [];
  const downloads: { id: number; download: Download }[] = [];
  const choosers: { id: number; multiple: boolean }[] = [];
  let acceptDialogs = false;

  const keep = <T extends { id: number }>(list: T[], entry: T) => {
    list.push(entry);
    const dropped = list.length > KEEP ? list.shift() : undefined;
    if (dropped) handles.delete(dropped.id);
  };

  const redact = (text: string) => {
    let result = text;
    for (const secret of secrets) result = result.replaceAll(secret, "***").replaceAll(encodeURIComponent(secret), "***");
    return result;
  };
  const clip = (text: string, chars: number) => (text.length > chars ? `${text.slice(0, chars)}...` : text);

  page.on("request", (request) => {
    const entry = { id: ++lastId, method: request.method(), url: request.url(), type: request.resourceType(), startedAt: Date.now() };
    entries.set(request, entry);
    handles.set(entry.id, request);
    keep(APP_TYPES.has(entry.type) ? requests : assets, entry);
  });
  const finish = (request: Request, update: Partial<NetworkEntry>) => {
    const entry = entries.get(request);
    if (!entry) return;
    entries.delete(request);
    Object.assign(entry, update, { durationMs: Date.now() - entry.startedAt });
  };
  page.on("response", (response) => {
    const entry = entries.get(response.request());
    if (entry) entry.status = response.status();
  });
  page.on("requestfinished", (request) => finish(request, {}));
  page.on("requestfailed", (request) => finish(request, { failure: request.failure()?.errorText ?? "failed" }));
  page.on("console", (message: ConsoleMessage) => {
    // Chromium logs each failed request again as a console error. The network list already has it.
    if (message.text().startsWith("Failed to load resource:")) return;
    const { url, lineNumber } = message.location();
    keep(messages, { id: ++lastId, level: message.type(), text: message.text(), ...(url && { location: `${url}:${lineNumber}` }) });
  });
  page.on("pageerror", (error) => {
    const at = error.stack?.split("\n").find((line) => line.trim().startsWith("at "))?.trim();
    keep(messages, { id: ++lastId, level: "pageerror", text: `${error.name}: ${error.message}`, ...(at && { location: at }) });
  });

  // With a listener, Chromium shows no native dialog. Without this report, a click that opens one looks like it did nothing.
  page.on("filechooser", (chooser) => keep(choosers, { id: ++lastId, multiple: chooser.isMultiple() }));

  const context = page.context();
  context.on("dialog", (dialog) => {
    // A dismissed beforeunload dialog would stop each navigation away from a form.
    const accept = acceptDialogs || dialog.type() === "beforeunload";
    keep(dialogs, { id: ++lastId, type: dialog.type(), message: dialog.message(), response: accept ? "accepted" : "dismissed" });
    void (accept ? dialog.accept(dialog.defaultValue()) : dialog.dismiss()).catch(() => undefined);
  });
  context.on("page", (popup) => keep(popups, { id: ++lastId, popup }));
  // Playwright reports a popup only after its server answers. Until then, its first request is the only sign of it.
  const popupNavigations = new Map<Request, number>();
  context.on("request", (request) => {
    if (request.isNavigationRequest() && !frameOf(request)) popupNavigations.set(request, ++lastId);
  });
  context.on("requestfinished", (request) => popupNavigations.delete(request));
  context.on("requestfailed", (request) => {
    popupNavigations.delete(request);
    if (!request.isNavigationRequest() || request.failure()?.errorText !== "net::ERR_BLOCKED_BY_CLIENT") return;
    const frame = frameOf(request);
    if (frame !== page.mainFrame() && !frame?.parentFrame()) keep(popups, { id: ++lastId, blockedUrl: request.url() });
  });
  context.on("download", (download) => keep(downloads, { id: ++lastId, download }));

  /** Waits a short time for each file. A download that is not complete is `pending`. */
  const showDownloads = (list: Download[]) => {
    const timeUp = new Promise<{ pending: true }>((resolve) => setTimeout(resolve, DOWNLOAD_WAIT_MS, { pending: true }).unref());
    return Promise.all(list.map(async (download) => {
      const finished = download.failure().then(async (failure) => {
        if (failure) return { failure };
        const path = await download.path();
        return { path, bytes: (await stat(path)).size };
      });
      return { name: download.suggestedFilename(), ...(await Promise.race([finished, timeUp])) };
    }));
  };

  /**
   * Closes the popups that no script can use: those with no `window.opener`, and those that allowHosts blocked.
   * A popup with an opener stays open, because the app can write to it or wait for its message.
   */
  const closePopups = async (list: Page[]) => {
    for (const popup of list.filter((candidate) => !candidate.isClosed())) {
      const hasOpener = !popup.url().startsWith("chrome-error:") && await popup.evaluate<boolean>("!!window.opener").catch(() => false);
      if (!hasOpener) await popup.close();
    }
  };

  const showRequest = ({ id, method, url, type, status, failure, durationMs }: NetworkEntry) => ({
    id, method, url: clip(redact(url), URL_CHARS), type,
    ...(status !== undefined && { status }), ...(failure !== undefined && { failure }),
    ...(durationMs !== undefined ? { durationMs } : failure === undefined && status === undefined && { pending: true }),
  });
  const showMessage = ({ id, level, text, location }: ConsoleEntry) => ({ id, level, text: clip(redact(text), TEXT_CHARS), ...(location && { location: redact(location) }) });
  const isError = (message: ConsoleEntry) => message.level === "error" || message.level === "pageerror";

  return {
    /** The last id so far. Pass it as `since` to see only what happens next. */
    cursor: () => lastId,

    addSecret(secret: string) {
      // A snapshot cuts a value at 200 characters, so the first 200 characters of a long secret are hidden too.
      if (secret.length >= 3) secrets.add(secret).add(secret.slice(0, 200));
    },

    redact,

    /** While true, each dialog that opens is accepted. The default is to dismiss it. */
    acceptDialogs(accept: boolean) {
      acceptDialogs = accept;
    },

    /** A short account of what happened after `since`, for an action result. */
    async activity(since: number) {
      const newRequests = [...requests, ...assets].filter((entry) => entry.id > since).sort((a, b) => a.id - b.id);
      const newMessages = messages.filter((message) => message.id > since);
      const errors = newMessages.filter(isError);
      const opened = popups.filter((entry) => entry.id > since);
      // A popup that shows no page is left out: a blocked one has its own entry, and a download has one too.
      const shownPopups = opened.flatMap(({ popup, blockedUrl }): PopupReport[] => {
        const url = blockedUrl ?? popup!.url();
        if (!url || url.startsWith("chrome-error:")) return [];
        return [{ url: clip(redact(url), URL_CHARS), ...(blockedUrl && { blocked: true }) }];
      });
      for (const [request, id] of popupNavigations) {
        if (id > since) shownPopups.push({ url: clip(redact(request.url()), URL_CHARS), pending: true });
      }
      const newDownloads = downloads.filter((entry) => entry.id > since).map((entry) => entry.download);
      const files = await showDownloads(newDownloads);
      // A popup that still downloads a file stays open, so that the download can finish.
      const busy = new Set(newDownloads.filter((_, i) => "pending" in files[i]!).map((download) => download.page()));
      await closePopups(opened.flatMap(({ popup }) => (popup && !busy.has(popup) ? [popup] : [])));
      const shownDialogs = dialogs.filter((entry) => entry.id > since)
        .map(({ type, message, response }) => ({ type, message: clip(redact(message), TEXT_CHARS), response }));
      const chooser = choosers.findLast((entry) => entry.id > since);
      return {
        ...(chooser && { fileChooser: { multiple: chooser.multiple } }),
        ...(shownDialogs.length > 0 && { dialogs: shownDialogs }),
        ...(shownPopups.length > 0 && { popups: shownPopups }),
        ...(files.length > 0 && { downloads: files }),
        network: {
          requests: newRequests.filter((entry) => APP_TYPES.has(entry.type)).length,
        aborted: newRequests.filter((entry) => entry.failure === ABORTED).length,
          failed: newRequests.filter(isFailed).slice(0, FAILED_IN_SUMMARY).map(showRequest),
        },
        console: {
          errors: errors.length,
          warnings: newMessages.filter((message) => message.level === "warning").length,
          messages: errors.slice(0, MESSAGES_IN_SUMMARY).map(showMessage),
        },
      };
    },

    listRequests(filter: { since: number; failed: boolean; all: boolean; contains?: string; limit: number }) {
      const matches = [...requests, ...(filter.all ? assets : assets.filter(isFailed))].sort((a, b) => a.id - b.id).filter((entry) =>
        entry.id > filter.since
        && (!filter.failed || isFailed(entry))
        && (filter.contains === undefined || entry.url.includes(filter.contains)));
      return { requests: matches.slice(-filter.limit).map(showRequest), ...(matches.length > filter.limit && { omitted: matches.length - filter.limit }), cursor: lastId };
    },

    listMessages(filter: { since: number; level: "error" | "warning" | "all"; limit: number }) {
      const matches = messages.filter((message) =>
        message.id > filter.since
        && (filter.level === "all" || isError(message) || (filter.level === "warning" && message.level === "warning")));
      return { messages: matches.slice(-filter.limit).map(showMessage), ...(matches.length > filter.limit && { omitted: matches.length - filter.limit }), cursor: lastId };
    },

    /** One request with its bodies. Headers are left out, because they can hold tokens and cookies. */
    async requestDetail(id: number) {
      const entry = [...requests, ...assets].find((candidate) => candidate.id === id);
      const request = handles.get(id);
      if (!entry || !request) return undefined;
      const response = await request.response().catch(() => null);
      const requestType = request.headers()["content-type"];
      const responseType = response?.headers()["content-type"];
      const requestBody = request.postData();
      let responseBody: string | undefined;
      if (response && responseType && TEXT_CONTENT.test(responseType)) {
        responseBody = await response.text().catch(() => "(The body is no longer available. The page may have navigated.)");
      }
      const body = (text: string | null | undefined) => {
        if (text === null || text === undefined) return {};
        const redacted = redact(text);
        return redacted.length > BODY_CHARS ? { text: redacted.slice(0, BODY_CHARS), truncated: true } : { text: redacted };
      };
      const requestPart = body(requestBody);
      const responsePart = body(responseBody);
      return {
        ...showRequest(entry),
        ...(requestType && { requestContentType: requestType }),
        ...(requestPart.text !== undefined && { requestBody: requestPart.text }),
        ...(requestPart.truncated && { requestBodyTruncated: true }),
        ...(responseType && { responseContentType: responseType }),
        ...(responsePart.text !== undefined && { responseBody: responsePart.text }),
        ...(responsePart.truncated && { responseBodyTruncated: true }),
      };
    },
  };
}
export type Observer = ReturnType<typeof observe>;
