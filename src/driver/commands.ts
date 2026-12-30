import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { loadConfig, storageStatePath } from "../config.ts";
import { call, doctor, OPTIONS_ENV, START_ERROR, startDriver, stopDriver } from "./client.ts";
import { DriverError, DriverOptions, driverPaths, MAX_TIMEOUT_MS, type DriverPaths, type RequestInput } from "./protocol.ts";

type Args = { positionals: string[]; values: Record<string, string | boolean | string[] | undefined>; paths: DriverPaths };

interface Command {
  usage: string;
  summary: string;
  details: string;
  examples: string[];
  options?: ParseArgsOptionsConfig;
  positionals: [min: number, max: number];
  run(args: Args): Promise<object>;
}

const TARGET_OPTIONS: ParseArgsOptionsConfig = { fp: { type: "string" }, "dry-run": { type: "boolean" } };
const TARGET_DETAILS = `<index> is an element index from the last snapshot. The driver checks the guards first: the page still has the
fingerprint of your last snapshot (or --fp), and the element is connected, visible, enabled, not covered, and stays in allowHosts.
A refused action does nothing and returns { ok: false, error: { code: "refused", reason, hint } }.
--dry-run runs the guards and names the target, with no input.
The result has the new url, title, fingerprint, pageChanged, and the page text lines that changed.`;
const EFFECT_DETAILS = `The result also has "dialogs", "popups", and "downloads" when the action caused them. A dialog is dismissed,
unless you pass --accept-dialogs. A beforeunload dialog is always accepted. The driver stays on its page when a popup opens.`;

const ask = (paths: DriverPaths, request: RequestInput) => call(paths, request).then((reply) => {
  if (!reply.ok) throw new DriverError(reply.error.code, reply.error.message, reply.error.hint, reply.error);
  const { ok: _ok, ...rest } = reply;
  return rest;
});

function parseIndex(value: string | undefined) {
  const index = Number(value);
  if (!Number.isInteger(index) || index < 1) {
    throw new DriverError("usage", `"${value}" is not an element index.`, "Use the `index` of an element from `qavo browser snapshot`, for example `qavo browser click 7`.");
  }
  return index;
}

function parseCount(value: string | boolean | string[] | undefined, flag: string, min: number) {
  if (value === undefined) return undefined;
  const count = Number(value);
  if (!Number.isInteger(count) || count < min) throw new DriverError("usage", `${flag} must be a whole number from ${min}.`, `Example: \`${flag} ${Math.max(min, 5)}\`.`);
  return count;
}

function parseTimeout(value: string | boolean | string[] | undefined) {
  const timeout = parseCount(value, "--timeout", 1);
  if (timeout !== undefined && timeout > MAX_TIMEOUT_MS) throw new DriverError("usage", `--timeout must be ${MAX_TIMEOUT_MS} or less.`, "Example: `--timeout 30000`.");
  return timeout;
}

const SINCE_OPTIONS: ParseArgsOptionsConfig = { "last-action": { type: "boolean" }, since: { type: "string" }, limit: { type: "string" } };
const SINCE_DETAILS = `--last-action lists only what happened since the start of the last action (click, hover, type, select, upload, press, scroll, open).
--since <cursor> lists only what happened after a cursor. Each list returns its "cursor"; pass it next time to see only new entries.
--limit <n> keeps the last n entries (default 50). The driver keeps the last 500 requests and 500 messages.`;

const since = (args: Args) => ({
  lastAction: args.values["last-action"] === true,
  ...(args.values.since !== undefined && { since: parseCount(args.values.since, "--since", 0) }),
  ...(args.values.limit !== undefined && { limit: parseCount(args.values.limit, "--limit", 1) }),
});

const target = (args: Args) => ({
  index: parseIndex(args.positionals[0]),
  ...(typeof args.values.fp === "string" && { fingerprint: args.values.fp }),
  dryRun: args.values["dry-run"] === true,
});

function parsePermissions(values: Args["values"]) {
  const names = (values.permission as string[] | undefined) ?? [];
  const position = typeof values.geolocation === "string" ? values.geolocation : undefined;
  const permissions = DriverOptions.shape.permissions.safeParse([...new Set([...names, ...(position ? ["geolocation"] : [])])]);
  if (!permissions.success) {
    throw new DriverError("usage", `--permission takes geolocation, clipboard-read, or clipboard-write, not "${names.join(", ")}".`, "Example: `--permission clipboard-read`.");
  }
  if (position === undefined) {
    if (names.includes("geolocation")) {
      throw new DriverError("usage", "--permission geolocation needs a position. Without one, Chromium only times out.", "Use `--geolocation=<lat>,<lon>`, which also grants the permission.");
    }
    return { permissions: permissions.data };
  }
  const [latitude, longitude] = position.split(",").map((part) => (part.trim() ? Number(part) : NaN));
  const geolocation = DriverOptions.shape.geolocation.safeParse({ latitude, longitude });
  if (position.split(",").length !== 2 || !geolocation.success) {
    throw new DriverError("usage", `"${position}" is not a position.`, "Pass `--geolocation=<lat>,<lon>`, latitude -90 to 90 and longitude -180 to 180, for example `--geolocation=-33.87,151.21`.");
  }
  return { permissions: permissions.data, geolocation: geolocation.data };
}

function parseViewport(value: string) {
  const match = /^(\d+)x(\d+)$/.exec(value);
  const viewport = DriverOptions.shape.viewport.safeParse({ width: Number(match?.[1]), height: Number(match?.[2]) });
  if (!viewport.success) throw new DriverError("usage", `"${value}" is not a viewport size.`, "Pass `--viewport <width>x<height>`, each from 200 to 4000, for example `--viewport 390x844`.");
  return viewport.data;
}

async function parseUploadDir(value: string | undefined) {
  if (value === undefined) return undefined;
  const dir = resolve(value);
  if (!(await stat(dir).catch(() => null))?.isDirectory()) {
    throw new DriverError("usage", `--upload-dir ${dir} is not a folder.`, "Pass a folder that holds only the files to upload.");
  }
  return dir;
}

const COMMANDS: Record<string, Command> = {
  start: {
    usage: "start [url] [--headed] [--allow-host <host>]... [--storage-state <file>] [--config <file>] [--idle-minutes <n>] [--viewport <w>x<h>] [--upload-dir <dir>] [--permission <name>]... [--geolocation=<lat>,<lon>]",
    summary: "Start a driver: a browser that stays open between commands.",
    details: `Opens [url] in a new browser and waits until the driver answers. [url] can be a path such as /settings
when qavo.config.ts (found from the current directory) has a url. Without [url], uses the config url.
allowHosts come from the config, else the host of [url]; --allow-host adds more. Navigation to other hosts is blocked.
--storage-state loads a session saved by \`qavo login\` (config storageState also works).
The driver stops after --idle-minutes with no command (default 30).
--viewport sets the page size (default 1280x800). --upload-dir is the only folder that \`upload\` reads files from.
--permission grants geolocation, clipboard-read, or clipboard-write to the origin of [url]. Without it, the app gets "denied".
--geolocation=<lat>,<lon> sets the position and grants geolocation. Use the = form, so that a minus sign works.
With --headed, the clipboard can be the real system clipboard.`,
    examples: ["qavo browser start http://localhost:5173", "qavo browser start /work-orders --storage-state ~/.qavo/sessions/localhost%3A5173.json", "qavo browser start http://localhost:5173 --name review-42 --headed", "qavo browser start http://localhost:5173 --viewport 390x844 --upload-dir ./qa/files", "qavo browser start http://localhost:5173 --geolocation=40.71,-74.01 --permission clipboard-read"],
    options: {
      headed: { type: "boolean" },
      "allow-host": { type: "string", multiple: true },
      "storage-state": { type: "string" },
      config: { type: "string" },
      "idle-minutes": { type: "string" },
      viewport: { type: "string" },
      "upload-dir": { type: "string" },
      permission: { type: "string", multiple: true },
      geolocation: { type: "string" },
    },
    positionals: [0, 1],
    async run({ positionals, values, paths }) {
      const { config, baseDir } = await loadConfig(values.config as string | undefined, process.cwd());
      const raw = positionals[0] ?? config.url;
      if (!raw) throw new DriverError("usage", "No URL to open.", "Pass a URL, for example `qavo browser start http://localhost:5173`, or set url in qavo.config.ts.");
      const url = URL.parse(raw, config.url)?.href;
      if (!url) throw new DriverError("usage", `"${raw}" is not a URL.`, "Pass an absolute URL such as http://localhost:5173, or a path with a config url.");
      const idleMinutes = Number(values["idle-minutes"] ?? 30);
      if (!(idleMinutes > 0)) throw new DriverError("usage", "--idle-minutes must be a positive number.");
      let storageState: string | undefined;
      try {
        storageState = storageStatePath(values["storage-state"] as string | undefined, config, baseDir);
      } catch (error) {
        throw new DriverError("no_storage_state", (error as Error).message, "Run `qavo login <url>` to save a session, or leave out --storage-state.");
      }
      const allowHosts = [...new Set([...(config.allowHosts ?? [new URL(url).host]), ...((values["allow-host"] as string[] | undefined) ?? [])])];
      const options = DriverOptions.parse({
        url, headed: values.headed === true, storageState, allowHosts, idleMinutes,
        viewport: parseViewport((values.viewport as string | undefined) ?? "1280x800"),
        uploadDir: await parseUploadDir(values["upload-dir"] as string | undefined),
        ...parsePermissions(values),
      });
      const { ok: _ok, ...status } = await startDriver(paths, options);
      return status;
    },
  },
  stop: {
    usage: "stop [--dry-run]",
    summary: "Close the driver's browser and remove its socket.",
    details: "Also cleans up a driver that crashed or stopped answering. --dry-run reports what would be stopped and removed.",
    examples: ["qavo browser stop", "qavo browser stop --name review-42 --dry-run"],
    options: { "dry-run": { type: "boolean" } },
    positionals: [0, 0],
    run: ({ values, paths }) => stopDriver(paths, values["dry-run"] === true),
  },
  status: {
    usage: "status",
    summary: "Show the driver's page, allowHosts, and process.",
    details: "Fails with not_running when no driver answers.",
    examples: ["qavo browser status"],
    positionals: [0, 0],
    run: ({ paths }) => ask(paths, { command: "status" }),
  },
  doctor: {
    usage: "doctor",
    summary: "Check Node, Chromium, and the driver. Each failed check has a fix.",
    details: "Run it first when anything looks wrong. It works when no driver is running.",
    examples: ["qavo browser doctor"],
    positionals: [0, 0],
    run: ({ paths }) => doctor(paths),
  },
  open: {
    usage: "open <url>",
    summary: "Navigate to a URL or a path, then wait until the page settles.",
    details: "A path resolves against the current page. Hosts outside allowHosts are refused.",
    examples: ["qavo browser open /settings", "qavo browser open http://localhost:5173/work-orders?status=open"],
    positionals: [1, 1],
    run: ({ positionals, paths }) => ask(paths, { command: "open", url: positionals[0]! }),
  },
  snapshot: {
    usage: "snapshot",
    summary: "Read the settled page: url, title, visible text, elements with indices, and the fingerprint.",
    details: `Waits until no fetch or XHR is open and the page has not changed for 250 ms (5 s at most).
Each element has an index, role, name, value, state (checked, selected, expanded, pressed), context, and the
operations it allows (CLICK, TYPE_TEXT, SELECT with options). Password values are never included.
["UPLOAD"] is a file input (or its label): use \`upload\`. ["HOVER"] is a control with opacity 0: use \`hover\`, then act.
Hints: nth and of (only for elements with the same role, name, and context), testId, id, href, inputType.
Actions use these indices. An index stays the same for the same element until the page reloads.`,
    examples: ["qavo browser snapshot"],
    positionals: [0, 0],
    run: ({ paths }) => ask(paths, { command: "snapshot" }),
  },
  click: {
    usage: "click <index> [--fp <fingerprint>] [--dry-run] [--accept-dialogs]",
    summary: "Click an element by snapshot index.",
    details: `${TARGET_DETAILS}\n${EFFECT_DETAILS}
"fileChooser" means that the click opened a file chooser, and no file was set. Use \`upload\` with the same element.`,
    examples: ["qavo browser click 7", "qavo browser click 7 --dry-run", "qavo browser click 7 --accept-dialogs   # press OK on a confirm()"],
    options: { ...TARGET_OPTIONS, "accept-dialogs": { type: "boolean" } },
    positionals: [1, 1],
    run: (args) => ask(args.paths, { command: "click", ...target(args), acceptDialogs: args.values["accept-dialogs"] === true }),
  },
  type: {
    usage: "type <index> <text> | type <index> --env <NAME>   [--fp <fingerprint>] [--dry-run]",
    summary: "Replace the text in an editable element.",
    details: `${TARGET_DETAILS}
The output never echoes the text. A password field accepts text only from --env: the value of that environment
variable (from the shell or .env), so that the secret never passes through your context.`,
    examples: ["qavo browser type 4 \"Ada Lovelace\"", "qavo browser type 5 --env QA_PASSWORD", "qavo browser type 4 \"\"   # clear the field"],
    options: { ...TARGET_OPTIONS, env: { type: "string" } },
    positionals: [1, 2],
    run(args) {
      const name = args.values.env as string | undefined;
      const literal = args.positionals[1];
      if ((name === undefined) === (literal === undefined)) {
        throw new DriverError("usage", "Pass either <text> or --env <NAME>, not both.", "Example: `qavo browser type 4 \"Ada\"` or `qavo browser type 5 --env QA_PASSWORD`.");
      }
      let text = literal;
      if (name !== undefined) {
        text = process.env[name];
        if (text === undefined) throw new DriverError("missing_env", `The environment variable ${name} is not set.`, `Set ${name} in the shell or in .env in the current directory.`);
      }
      return ask(args.paths, { command: "type", ...target(args), text: text!, ...(name !== undefined && { env: name }) });
    },
  },
  select: {
    usage: "select <index> <value> [--fp <fingerprint>] [--dry-run]",
    summary: "Choose an option in a native <select> by option value.",
    details: `${TARGET_DETAILS}\nUse the option \`value\` from the snapshot, not its label. For a custom listbox, click it, then click the option.`,
    examples: ["qavo browser select 9 billing"],
    options: TARGET_OPTIONS,
    positionals: [2, 2],
    run: (args) => ask(args.paths, { command: "select", ...target(args), value: args.positionals[1]! }),
  },
  hover: {
    usage: "hover <index> [--fp <fingerprint>] [--dry-run]",
    summary: "Move the mouse over an element, for example to show controls that appear on hover.",
    details: `${TARGET_DETAILS}
An element with operations ["HOVER"] is hidden by opacity 0. After the hover, it has its normal operations and the same index.
The mouse stays there until the next action moves it. A control that hover shows with display:none cannot be reached.`,
    examples: ["qavo browser hover 12"],
    options: TARGET_OPTIONS,
    positionals: [1, 1],
    run: (args) => ask(args.paths, { command: "hover", ...target(args) }),
  },
  upload: {
    usage: "upload <index> <path>... [--fp <fingerprint>] [--dry-run]",
    summary: "Choose files: click the element, then answer the file chooser that opens.",
    details: `${TARGET_DETAILS}
The element is a file input, its label (operations ["UPLOAD"]), or any CLICK element that opens a file chooser.
Each file must be in the folder of \`start --upload-dir\`. The result has "uploaded" with each name and size, never the content.
The click happens also when the result is no_file_chooser or too_many_files.`,
    examples: ["qavo browser upload 5 qa/files/invoice.pdf", "qavo browser upload 5 photo-1.png photo-2.png"],
    options: TARGET_OPTIONS,
    positionals: [2, Infinity],
    run: (args) => ask(args.paths, { command: "upload", ...target(args), paths: args.positionals.slice(1).map((path) => resolve(path)) }),
  },
  press: {
    usage: "press <key> [--accept-dialogs]",
    summary: "Press a key or chord on the focused element, then wait until the page settles.",
    details: `Uses Playwright key names. ControlOrMeta is Meta on macOS and Control elsewhere.\n${EFFECT_DETAILS}`,
    examples: ["qavo browser press Enter", "qavo browser press Escape", "qavo browser press ControlOrMeta+KeyK"],
    options: { "accept-dialogs": { type: "boolean" } },
    positionals: [1, 1],
    run: ({ positionals, values, paths }) => ask(paths, { command: "press", key: positionals[0]!, acceptDialogs: values["accept-dialogs"] === true }),
  },
  scroll: {
    usage: "scroll <up|down>",
    summary: "Scroll the page by most of one screen.",
    details: "Elements below the fold are already in the snapshot. Scroll to load more content or to see it in a screenshot.",
    examples: ["qavo browser scroll down"],
    positionals: [1, 1],
    run({ positionals, paths }) {
      const direction = positionals[0];
      if (direction !== "up" && direction !== "down") throw new DriverError("usage", `"${direction}" is not a direction.`, "Use `qavo browser scroll down` or `qavo browser scroll up`.");
      return ask(paths, { command: "scroll", direction });
    },
  },
  "wait-settle": {
    usage: "wait-settle [--timeout <ms>]",
    summary: "Wait until no fetch or XHR is open and the page stops changing (5 s at most).",
    details: `Use it instead of a fixed sleep after an action that starts slow work. Returns a short summary, not the full snapshot.
"settled" is false when the page did not become quiet in time. --timeout changes the limit (1 to 60000 ms).`,
    examples: ["qavo browser wait-settle", "qavo browser wait-settle --timeout 20000"],
    options: { timeout: { type: "string" } },
    positionals: [0, 0],
    run: ({ values, paths }) => {
      const timeout = parseTimeout(values.timeout);
      return ask(paths, { command: "wait-settle", ...(timeout !== undefined && { timeout }) });
    },
  },
  wait: {
    usage: "wait text|no-text <text> | wait element|gone <role> <name>   [--timeout <ms>]",
    summary: "Wait until a text or an element appears or goes away.",
    details: `text and no-text look for a part of the visible text of the full page. The match is case-sensitive, and each run of
whitespace counts as one space. element and gone take the exact role and name from a snapshot. element needs a
control that a snapshot lists. gone needs no such control, listed or covered.
The default --timeout is 10000 ms (60000 at most). On timeout the error code is wait_timeout.`,
    examples: ["qavo browser wait text \"Order saved\"", "qavo browser wait no-text \"Saving\" --timeout 30000", "qavo browser wait element button \"Save\"", "qavo browser wait gone button \"Cancel\""],
    options: { timeout: { type: "string" } },
    positionals: [2, 3],
    run({ positionals, values, paths }) {
      const [kind, first, second] = positionals;
      const timeout = parseTimeout(values.timeout);
      const usage = new DriverError("usage", "Pass `text <text>`, `no-text <text>`, `element <role> <name>`, or `gone <role> <name>`.",
        "Example: `qavo browser wait text \"Order saved\"`. Quote a text or a name that has spaces.");
      if ((kind === "text" || kind === "no-text") && second === undefined && first!.trim()) {
        return ask(paths, { command: "wait", until: { kind, value: first! }, ...(timeout !== undefined && { timeout }) });
      }
      if ((kind === "element" || kind === "gone") && second !== undefined) {
        return ask(paths, { command: "wait", until: { kind, role: first!, value: second }, ...(timeout !== undefined && { timeout }) });
      }
      throw usage;
    },
  },
  screenshot: {
    usage: "screenshot [path] [--full-page]",
    summary: "Save a PNG of the page as evidence.",
    details: "Without [path], saves under the driver's screenshots directory. The result has the absolute path.",
    examples: ["qavo browser screenshot", "qavo browser screenshot /tmp/after-save.png --full-page"],
    options: { "full-page": { type: "boolean" } },
    positionals: [0, 1],
    run: ({ positionals, values, paths }) =>
      ask(paths, { command: "screenshot", ...(positionals[0] && { path: resolve(positionals[0]) }), fullPage: values["full-page"] === true }),
  },
  network: {
    usage: "network [id] [--failed] [--filter <text>] [--all] [--last-action] [--since <cursor>] [--limit <n>]",
    summary: "List the page's requests with method, URL, status, and time, or show one request with its bodies.",
    details: `Each action result already has a short "network" summary: the count of app requests and the failed ones.
Use this command for the full list. It shows document, fetch, XHR, WebSocket, and EventSource requests,
and any request that failed. --all adds scripts, styles, images, and fonts.
A request failed when it has a "failure" (for example net::ERR_CONNECTION_REFUSED) or a status of 400 or more.
--failed lists only failed requests. --filter <text> keeps URLs that contain the text.
With [id], shows that request with its request body and text response body (4000 characters at most).
Headers are never shown, because they can hold tokens and cookies. Secrets typed with --env show as ***.
${SINCE_DETAILS}`,
    examples: ["qavo browser network --last-action", "qavo browser network --failed", "qavo browser network --filter /api/orders", "qavo browser network 42"],
    options: { failed: { type: "boolean" }, filter: { type: "string" }, all: { type: "boolean" }, ...SINCE_OPTIONS },
    positionals: [0, 1],
    run: (args) => ask(args.paths, {
      command: "network",
      ...(args.positionals[0] !== undefined && { id: parseIndex(args.positionals[0]) }),
      failed: args.values.failed === true,
      all: args.values.all === true,
      ...(typeof args.values.filter === "string" && { contains: args.values.filter }),
      ...since(args),
    }),
  },
  console: {
    usage: "console [--level error|warning|all] [--last-action] [--since <cursor>] [--limit <n>]",
    summary: "List the page's console messages and uncaught errors.",
    details: `Each action result already has a short "console" summary: the count of errors and warnings, and the first errors.
Each message has a level: log, info, debug, warning, error, or pageerror (an uncaught exception, with the line it came from).
--level error lists error and pageerror. --level warning adds warning. The default is all.
${SINCE_DETAILS}`,
    examples: ["qavo browser console --level error", "qavo browser console --last-action"],
    options: { level: { type: "string" }, ...SINCE_OPTIONS },
    positionals: [0, 0],
    run(args) {
      const level = args.values.level ?? "all";
      if (level !== "error" && level !== "warning" && level !== "all") {
        throw new DriverError("usage", `"${String(level)}" is not a level.`, "Use --level error, --level warning, or --level all.");
      }
      return ask(args.paths, { command: "console", level, ...since(args) });
    },
  },
  eval: {
    usage: "eval <expression> | eval --file <path>",
    summary: "Read page state with a JavaScript expression. The result is JSON.",
    details: `Runs one expression in the page and returns its value as JSON. A promise is awaited (10 s at most).
An element becomes a short tag such as "<h1>" or "<input#email>". Output over 20000 characters is cut.
Use it to read what the snapshot does not show: localStorage, a data attribute, a computed style, or app state on window.
eval is for reading, not for acting. It passes no guards and does not update the fingerprint that actions check.
If the expression changed the page, the result has "pageChanged": true and a warning, and the next action needs a new snapshot.
Do not use eval to do the step that you verify: a check that clicks through eval proves nothing about the UI.
For statements, wrap them: (() => { ...; return value; })(). --file reads the expression from a file.
Secrets typed with --env show as ***.`,
    examples: [
      "qavo browser eval \"document.title\"",
      "qavo browser eval \"localStorage.getItem('theme')\"",
      "qavo browser eval \"getComputedStyle(document.querySelector('main')).display\"",
      "qavo browser eval --file /tmp/read-cart.js",
    ],
    options: { file: { type: "string" } },
    positionals: [0, 1],
    async run(args) {
      const file = args.values.file as string | undefined;
      const inline = args.positionals[0];
      if ((file === undefined) === (inline === undefined)) {
        throw new DriverError("usage", "Pass either <expression> or --file <path>, not both.", "Example: `qavo browser eval \"document.title\"`.");
      }
      const expression = file === undefined ? inline! : await readFile(resolve(file), "utf8").catch(() => {
        throw new DriverError("usage", `Could not read ${file}.`, "Pass the path of a file that holds one JavaScript expression.");
      });
      return ask(args.paths, { command: "eval", expression });
    },
  },
};

const OVERVIEW = `qavo browser: drive a real browser from a coding agent, one command at a time. No model runs inside.

Usage: qavo browser <command> [arguments] [--name <driver>]

Start a driver, read the page, act by element index, and keep evidence:
  qavo browser start http://localhost:5173
  qavo browser snapshot                 # elements with indices, text, fingerprint
  qavo browser type 4 "Ada Lovelace"
  qavo browser click 7                  # result shows what changed on the page, the network, and the console
  qavo browser network --last-action    # the requests that the click made, with status
  qavo browser screenshot /tmp/proof.png
  qavo browser stop

Commands:
${Object.entries(COMMANDS).map(([name, command]) => `  ${name.padEnd(12)} ${command.summary}`).join("\n")}

Every command prints one JSON object. Success: { "ok": true, ... }. Failure: { "ok": false, "error": { code, message, hint } }
with exit code 1; the hint says what to run instead.
--name <driver> (or QAVO_DRIVER) picks a driver, default "default". Use one name for each checkout or task.
Run \`qavo browser <command> --help\` for details and examples.`;

const helpFor = (name: string, command: Command) => `Usage: qavo browser ${command.usage} [--name <driver>]

${command.summary}

${command.details}

Examples:
${command.examples.map((example) => `  ${example}`).join("\n")}`;

/** Runs `qavo browser <argv>`. Prints JSON (or help text) and returns the exit code. */
export async function browserCommand(argv: string[]): Promise<number> {
  const [name, ...rest] = argv;
  if (name === "serve") return serve(rest);
  if (name === undefined || name === "--help" || name === "-h" || name === "help") {
    console.log(OVERVIEW);
    return 0;
  }
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  try {
    if (!command) {
      throw new DriverError("unknown_command", `"${name}" is not a qavo browser command.`, `Commands: ${Object.keys(COMMANDS).join(", ")}. Run \`qavo browser --help\`.`);
    }
    let parsed;
    try {
      parsed = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { ...command.options, name: { type: "string" }, help: { type: "boolean", short: "h" } },
      });
    } catch (error) {
      throw new DriverError("usage", (error as Error).message, `Run \`qavo browser ${name} --help\`.`);
    }
    if (parsed.values.help) {
      console.log(helpFor(name, command));
      return 0;
    }
    const [min, max] = command.positionals;
    if (parsed.positionals.length < min || parsed.positionals.length > max) {
      throw new DriverError("usage", `Usage: qavo browser ${command.usage}`, `Run \`qavo browser ${name} --help\` for examples.`);
    }
    const paths = driverPaths((parsed.values.name as string | undefined) ?? process.env.QAVO_DRIVER ?? "default");
    const result = await command.run({ positionals: parsed.positionals, values: parsed.values, paths });
    console.log(JSON.stringify({ ok: true, ...result }));
    return 0;
  } catch (error) {
    const driverError = error instanceof DriverError ? error : new DriverError("error", error instanceof Error ? error.message : String(error), "Run `qavo browser doctor`.");
    console.log(JSON.stringify({ ok: false, error: driverError }));
    return 1;
  }
}

/** The driver process itself. `qavo browser start` spawns it; it is not for direct use. */
async function serve(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { name: { type: "string" } } });
  const options = DriverOptions.parse(JSON.parse(process.env[OPTIONS_ENV] ?? "null"));
  delete process.env[OPTIONS_ENV];
  const { serveDriver } = await import("./daemon.ts");
  try {
    await serveDriver(driverPaths(values.name ?? "default"), options);
    return 0;
  } catch (error) {
    // The last log line is the error that `start` prints.
    const driverError = error instanceof DriverError ? error : new DriverError("start_failed", error instanceof Error ? error.message.split("\n")[0]! : String(error));
    console.error(`${START_ERROR}${JSON.stringify(driverError)}`);
    return 1;
  }
}
