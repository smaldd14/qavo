# qavo browser reference

`qavo browser` drives a real Chromium page for a coding agent, one command at a time. No model runs inside qavo. The agent reads the page, decides, and sends the next command.

`qavo browser --help` and `qavo browser <command> --help` print the same facts at the command line.

## How it works

`qavo browser start <url>` starts a **driver**: a background process that owns one browser page. Each later command connects to the driver through a Unix socket, sends one request, prints one JSON object, and exits. The page stays open between commands, so the app keeps its state.

```
agent ──> qavo browser click 7 ──(socket)──> driver ──> Chromium page
agent <── one JSON object on stdout <──────── driver
```

- The driver files are in `~/.qavo/drivers/<name>/`: `driver.sock`, `state.json`, `driver.log`, and `screenshots/`. Set `QAVO_HOME` to use a different root than `~/.qavo`.
- `--name <driver>` (or the `QAVO_DRIVER` environment variable) picks a driver. The default name is `default`. Use one name for each checkout or task, so that two agents do not share one page.
- The driver stops after 30 minutes with no command. `--idle-minutes` on `start` changes this.

## Output

Each command prints exactly one JSON object on stdout.

- Success: `{ "ok": true, ... }` and exit code `0`.
- Failure: `{ "ok": false, "error": { "code", "message", "hint", ... } }` and exit code `1`. The `hint` says what to run next.

`--help` prints plain text, not JSON.

## Commands

| Command | What it does |
| --- | --- |
| `start [url]` | Starts a driver and opens `url`. Fails with `already_running` if a driver with that name answers. |
| `stop` | Closes the browser and removes the driver files. It also cleans up a driver that crashed. |
| `status` | Shows the driver's URL, title, `allowHosts`, and process. |
| `doctor` | Checks Node, Chromium, and the driver. Each failed check has a `fix`. It works with no driver. |
| `open <url>` | Goes to a URL or a path, then waits until the page settles. A path resolves against the current page. A URL that is a file download leaves the page as it is, and the result has `downloads`. |
| `snapshot` | Waits until the page settles, then returns the full page state. |
| `click <index>` | Clicks an element. |
| `type <index> <text>` | Replaces the text in an editable element. `type <index> ""` clears it. |
| `type <index> --env NAME` | Types the value of environment variable `NAME`. A password field accepts only this form. |
| `select <index> <value>` | Chooses an option in a native `<select>` by option `value`. |
| `hover <index>` | Moves the mouse over an element. See [Hover](#hover). |
| `upload <index> <path>...` | Chooses files for the file chooser that a click on the element opens. See [Upload](#upload). |
| `press <key>` | Presses a key on the focused element, for example `Enter`, `Escape`, `Tab`, `ControlOrMeta+KeyK`. |
| `scroll <up\|down>` | Scrolls by most of one screen. |
| `wait-settle` | Waits until the page settles. Returns a short summary with `settled` and `waitedMs`. `--timeout <ms>` changes the 5 s limit (1 to 60000). |
| `wait <condition>` | Waits until a text or an element appears or goes away. See [Wait](#wait). |
| `screenshot [path]` | Saves a PNG. `--full-page` captures the full page. Without `path`, saves in the driver's `screenshots/` directory. |
| `network [id]` | Lists the page's requests with status and time, or shows one request with its bodies. See [Network](#network). |
| `console` | Lists console messages and uncaught page errors. See [Console](#console). |
| `eval <expression>` | Reads page state with a JavaScript expression and returns JSON. It is not an action. See [Eval](#eval). |

### `start` options

| Option | Effect |
| --- | --- |
| `--headed` | Shows the browser window. Use it when a human wants to watch. |
| `--allow-host <host>` | Adds a host (with port) that the page can visit. Repeat it for more hosts. |
| `--storage-state <file>` | Loads a login session that `qavo login` saved. |
| `--config <file>` | Uses this `qavo.config.ts`. Without it, `start` looks for `qavo.config.ts` in the current directory and its parents. |
| `--idle-minutes <n>` | Stops the driver after `n` minutes with no command. The default is 30. |
| `--viewport <w>x<h>` | The page size, each from 200 to 4000. The default is `1280x800`. `status` shows it. |
| `--upload-dir <dir>` | The only folder that `upload` reads files from. Put only test files in it. |
| `--permission <name>` | Grants `geolocation`, `clipboard-read`, or `clipboard-write`. Repeat it for more. |
| `--geolocation=<lat>,<lon>` | Sets the position (latitude -90 to 90, longitude -180 to 180), and grants `geolocation`. Use the `=` form, so that a minus sign works. |

`start` gets `url`, `allowHosts`, and `storageState` from the config when you do not give them. With a config `url`, `start /settings` opens a path in that app. Without a config `allowHosts`, the only allowed host is the host of `url`.

Permissions are granted only to the origin of the start URL. Without a grant, the app's location and clipboard calls fail as denied: use this to test what the app does when a user says no. `--permission geolocation` needs `--geolocation`, because Chromium only times out without a position. A browser gives these APIs only to `https` pages and to `localhost` addresses. With `--headed`, the clipboard can be the real system clipboard, so a copy can replace what you have there.

### Action options

`click`, `type`, `select`, `hover`, and `upload` take these options:

| Option | Effect |
| --- | --- |
| `--dry-run` | Runs the guards and names the target. Sends no input to the page. |
| `--fp <fingerprint>` | Checks against this fingerprint instead of the fingerprint from the last snapshot or action. |
| `--accept-dialogs` | `click` and `press` only. Accepts the dialogs that open during this action, as if the user pressed OK. |

## The snapshot

```json
{
  "ok": true,
  "url": "http://127.0.0.1:4173/spa.html",
  "title": "Queue",
  "text": "DS\nOpening balances\n2 left\n112 Automotive Blvd\nOwed at takeover\nSave and next",
  "elements": [
    { "index": 1, "role": "button", "name": "DS", "expanded": false, "haspopup": "menu", "operations": ["CLICK"] },
    { "index": 2, "role": "textbox", "name": "Owed at takeover", "value": "0.00", "operations": ["TYPE_TEXT"] },
    { "index": 3, "role": "button", "name": "Save and next", "operations": ["CLICK"] }
  ],
  "omitted": 0,
  "scroll": { "y": 0, "max": 0 },
  "fingerprint": "e396c9bf"
}
```

| Field | Meaning |
| --- | --- |
| `text` | The visible text of the page, one line for each text node, to 6000 characters. |
| `elements` | The controls that you can act on: visible, enabled, and not covered. At most 250. |
| `elements[].index` | The number to pass to `click`, `hover`, `type`, `select`, or `upload`. |
| `elements[].role`, `name` | The accessible role and name, for example `button` "Save". |
| `elements[].value` | The current value of a field. A password field never has a `value`. |
| `elements[].sensitive` | `true` for a password field. Type into it only with `--env`. |
| `elements[].checked`, `selected`, `expanded`, `pressed`, `haspopup` | The control's state. Read `checked` before you click a switch or a checkbox. |
| `elements[].context` | Text from the nearest row, list item, card, fieldset, or dialog. Use it to tell apart two buttons with the same name, for example two "Edit" buttons in a table. |
| `elements[].operations` | What the element is for: `CLICK`, `TYPE_TEXT`, `SELECT`, `UPLOAD`, or `HOVER`. `hover` works on each listed element, and `upload` also works on a `CLICK` element. |
| `elements[].options` | For `SELECT`: each option's `value` and `label`. Pass the `value`. |
| `elements[].nth`, `of` | Only when two or more elements have the same `role`, `name`, and `context`: the position (from 1, in page order) and the count. Covered elements count, so a toast does not shift `nth`. |
| `elements[].testId`, `id`, `href`, `inputType` | The `data-testid`, the `id`, the full URL of a link (cut at 200 characters), and the type of an `<input>` that is not `text`. Use them to find the element in the source code. |
| `omitted` | The number of controls after the first 250. If it is not 0, the page has more controls than the snapshot shows. `HOVER` and `UPLOAD` elements have their own limit of 250. |
| `covered` | Only when another layer covers controls: `count` of covered controls, and `by`, the layer that covers most of them, with its `tag`, `role`, and `text`. For example, a dev server error overlay: `{ "count": 21, "by": { "tag": "vite-error-overlay", "text": "Network connection lost. ..." } }`. The text includes an open shadow root. |
| `scroll` | The scroll position `y` and the largest position `max`. |
| `fingerprint` | A hash of the URL, the form values, and the controls, without the hints (`nth`, `of`, `testId`, `id`, `href`, `inputType`). Actions check it. |
| `settled` | Only `false`, when the page did not become quiet in 5 s, for example on a page that polls or has a clock. The snapshot can be incomplete. |

Rules for elements:

- When a dialog is open, the snapshot lists only the controls inside the top dialog.
- An element that another element covers (a toast, a sticky header, an overlay) is not in `elements`. The `covered` field says what covers it. An empty `elements` list with `covered` means that a layer covers the page: read `covered.by.text`, then close the layer (often `press Escape`) or fix its cause.
- Elements below the fold are in the snapshot. You do not need to scroll to act on them.
- A hint is not a handle. No command takes `testId`, `id`, or `nth`: act by `index`.
- A visible file input has `operations: ["UPLOAD"]`. When the input is hidden, its visible label has it. The `value` has the names of the chosen files.
- A control that only opacity 0 hides (its own or a parent's, with `pointer-events` not `none`) has `operations: ["HOVER"]`. Run `hover`, then act on the same index.
- An index stays the same for the same element until the page reloads. A new element gets a new index. After a navigation, take a new snapshot before you use an index.

## Action results

An action waits until the page settles and returns a short summary, not the full snapshot:

```json
{
  "ok": true,
  "target": { "index": 3, "role": "button", "name": "Save and next", "after": {} },
  "url": "http://127.0.0.1:4173/spa.html",
  "title": "Queue",
  "fingerprint": "669364f5",
  "elements": 3,
  "pageChanged": true,
  "changes": { "removed": ["2 left", "112 Automotive Blvd"], "added": ["1 left", "21 Aberdeen Ave"] },
  "network": { "requests": 1, "aborted": 0, "failed": [] },
  "console": { "errors": 0, "warnings": 0, "messages": [] }
}
```

- `target.after` is the target's state after the action: `checked`, `selected`, `expanded`, `pressed`, and `value` (not after `type`). For example, a switch that the click turned off has `"after": { "checked": false }`. It is `null` when the target is no longer on the page, or when the action loaded a new document. Read it: a toggle often changes no page text.
- `pageChanged` is `true` when the fingerprint, the number of elements, or the text changed.
- `covered` is present when a layer covers controls, as in a snapshot.
- `changes` lists up to 8 text lines that the action removed and added. It is absent when no text changed, or when the new text only repeats a line that is already on the page. This is the fastest way to see what an action did.
- `elements` is a count. To see new elements, run `snapshot`.
- `fingerprint` becomes the fingerprint for the next action. You can do several actions in a row without a snapshot, as long as you act on elements that you already know.
- `network` counts the app requests that the action caused (document, fetch, XHR, WebSocket, EventSource) and lists up to 5 that failed. A request failed when it has a `failure` other than `net::ERR_ABORTED`, or a status of 400 or more. `aborted` counts requests that the browser or the app canceled, for example a query that React cancels on navigation. Those are not failures.
- `console` counts the errors and warnings that the action caused and shows up to 3 errors. An uncaught exception has the level `pageerror`.
- `type` adds `typed: { characters, env? }`. It never shows the typed text.

These fields are present only when the action caused them:

```json
{
  "dialogs": [{ "type": "confirm", "message": "Delete the order?", "response": "dismissed" }],
  "popups": [{ "url": "http://localhost:5173/help" }],
  "downloads": [{ "name": "report.csv", "path": "/var/folders/.../3f2a", "bytes": 1204 }],
  "fileChooser": { "multiple": false },
  "settled": false
}
```

- `fileChooser: { "multiple": false }` means that the action opened a file chooser, and no file was set. A native file window does not open. Run `upload` with the same element.
- `dialogs` lists each `alert`, `confirm`, `prompt`, and `beforeunload` dialog. The driver dismisses it (Cancel), so a `confirm` answers no. With `--accept-dialogs`, it accepts it (OK), and a `prompt` gets its default text. A `beforeunload` dialog is always accepted.
- `popups` lists each new tab or window. The driver stays on its page: run `open <url>` to look at the popup's page. `blocked: true` means that `allowHosts` blocked the URL, and no request reached that host. `pending: true` means that the popup's page did not load before the settle limit. The driver closes each popup that has no `window.opener`. A popup with an opener stays open, so that the app can write to it or get its message.
- `downloads` lists each file. `path` is a temporary file that the driver removes when it stops: copy it if you need it. A file that did not complete in 2 s has `pending: true`. A failed download has `failure`.
- `settled: false` means that the page did not become quiet in 5 s. Run `wait` for the result that you expect.

`open` returns the same summary, with these fields. `click`, `hover`, `type`, `select`, `upload`, `press`, `scroll`, and `open` each start a new "last action" for `network --last-action` and `console --last-action`.

## Guards

Before `click`, `hover`, `type`, `select`, or `upload`, the driver checks these guards. If a guard fails, the driver sends no input and returns `error.code: "refused"` with a `reason`.

| `reason` | Cause | What to do |
| --- | --- | --- |
| `stale` | The page changed after your last snapshot or action. | Run `snapshot`, then use the new indices. |
| `missing` | The element is no longer on the page. | Run `snapshot`. |
| `hidden` | The element is hidden, for example in a closed menu or tab, or it shows only on hover. | For `["HOVER"]`, run `hover`. Else open the menu or tab, then run `snapshot`. |
| `disabled` | The element is disabled. | Fill the required fields first, or run `wait-settle`. |
| `covered` | Another element covers the target's center. | Close the dialog. For a toast, run `wait no-text "<toast text>"`. Then run `snapshot`. |
| `not_editable` | `type` on an element that is not a textbox, searchbox, spinbutton, or editable combobox. | Use `click` for a checkbox, radio, or switch. |
| `option` | `select` with a value that is not an enabled option. | Use a `value` from `options` in the snapshot. |
| `host` | A link goes to a host that is not in `allowHosts`. | Restart the driver with `--allow-host <host>` if the host is part of the app. |

The driver also blocks each top-level navigation to a host outside `allowHosts`, in the page and in its popups, for example a form post, a script redirect, or a new tab. An iframe can load another host.

## Hover

```sh
qavo browser hover 12
qavo browser click 12
```

`hover` moves the mouse to the center of the element, with the same guards and the same result as `click`. The mouse stays there until the next action moves it, so a control that the hover showed stays visible. A control with opacity 0 is not in `covered`, and `wait element` does not match it. For `wait gone`, it counts as gone.

## Upload

```sh
qavo browser start http://localhost:5173 --upload-dir ./qa/files
qavo browser upload 5 qa/files/invoice.pdf
qavo browser upload 5 qa/files/a.png qa/files/b.png
```

`upload` clicks the element with the same guards as `click`, then answers the file chooser that opens. The element can be a file input, its label, or a button that opens the chooser.

- Each path resolves against your current directory. The real file, after `..` and symlinks, must be in the `--upload-dir` folder. A symlink uploads under the name of its target.
- The driver checks all files before it sends any input, also with `--dry-run`.
- The result adds `"uploaded": [{ "name": "invoice.pdf", "bytes": 48213 }]`. It never shows the content.
- After `no_file_chooser` or `too_many_files`, the click did happen and no file is set.

## Wait

`wait` polls the page until a condition is true. It continues through a navigation.

```sh
qavo browser wait text "Order saved"
qavo browser wait no-text "Saving" --timeout 30000
qavo browser wait element button "Save"
qavo browser wait gone button "Cancel"
```

| Condition | True when |
| --- | --- |
| `text <text>` | The visible text of the full page contains `text`. The snapshot's 6000 character limit does not apply. |
| `no-text <text>` | The visible text does not contain it. |
| `element <role> <name>` | A control with this exact role and name is visible, enabled, and not covered. The 250 element limit does not apply. |
| `gone <role> <name>` | A snapshot would not list this control, also not as covered. A `["HOVER"]` element counts as gone. A hidden or disabled control counts as gone, and so does a control behind an open dialog. |

The text match is case-sensitive, and each run of whitespace counts as one space. Text that inline elements split, such as a bold part of a word, matches. `--timeout <ms>` is 10000 by default, and 60000 at most.

`no-text` and `gone` are also true before a text or a control first appears. To wait for slow work, wait for its result with `text` or `element`.

After the condition is true, `wait` waits until the page settles, and returns:

```json
{ "ok": true, "url": "http://localhost:5173/orders", "title": "Orders", "fingerprint": "669364f5", "elements": 12, "settled": true, "waitedMs": 840 }
```

## Error codes

| `code` | Cause | What to do |
| --- | --- | --- |
| `refused` | A guard stopped the action. See `reason` above. | Follow the `hint`. |
| `no_snapshot` | An action ran before any snapshot. | Run `snapshot`. |
| `not_running` | No driver answers for this name. | Run `start <url>`, with the same `--name`. |
| `already_running` | `start` found a driver with this name. | Use it, run `stop` first, or use another `--name`. |
| `start_failed` | The driver could not open the URL, or it did not start. | Check that the app runs at the URL. Read `driver.log`, then run `doctor`. |
| `navigation_failed` | `open` could not load the URL. | Check that the app still runs. |
| `host_not_allowed` | `open` to a host outside `allowHosts`. | Restart with `--allow-host <host>`. |
| `bad_url` | `open` got a value that is not a URL or a path. | Pass an absolute URL or a path such as `/settings`. |
| `no_upload_dir` | `upload`, and the driver has no `--upload-dir`. | Run `stop`, then `start <url> --upload-dir <dir>`. |
| `bad_file` | A path for `upload` is missing, is not a file, or is outside the upload folder. | Put the file in the folder, or restart with another `--upload-dir`. |
| `no_file_chooser` | The click of `upload` opened no file chooser in 2 s. The click happened. | Run `snapshot`, then upload to the control that opens the chooser. |
| `too_many_files` | Several files for a chooser that takes one. The click happened, and no file is set. | Run `upload` with one file. |
| `secret_literal` | `type` with literal text into a password field. | Put the value in an environment variable, then use `--env NAME`. |
| `missing_env` | `--env NAME`, and `NAME` is not set. | Set it in the shell or in `.env` in the current directory. |
| `no_storage_state` | The `--storage-state` file does not exist. | Ask a human to run `qavo login <url>`. |
| `wait_timeout` | The `wait` condition was not true before `--timeout`. | Run `snapshot` to see what the page shows. Pass a larger `--timeout` if the app is slow. |
| `bad_key` | `press` got an unknown key name. | Use a Playwright key name, for example `Enter` or `ArrowDown`. |
| `bad_path` | `screenshot` got a path that the driver cannot use. | Pass an absolute path, or no path. |
| `bad_name` | `--name` has characters other than letters, digits, `-`, or `_`, or is longer than 40. | Use a short plain name. |
| `path_too_long` | The socket path is longer than the Unix limit (about 103 bytes). | Set `QAVO_HOME` to a short directory, for example `/tmp/qavo`. |
| `timeout` | The driver did not answer in time. | Run `doctor`. If it stays stuck, run `stop`, then `start`. |
| `usage` | Wrong arguments. | Run `qavo browser <command> --help`. |
| `unknown_command` | The command does not exist. | Run `qavo browser --help`. |
| `bad_request` | The driver got a request that it cannot parse. | Run `qavo browser --help`. Report it as a bug if it continues. |
| `not_found` | `network <id>` with an id that the driver does not have. | Run `network` to list the ids. The driver keeps the last 500. |
| `eval_failed` | The expression threw an error or is not one expression. | Read the message. Wrap statements in `(() => { ...; return value; })()`. |
| `eval_timeout` | The expression did not finish in 10 seconds. | Do not wait on a promise that never resolves. Use `wait-settle` to wait for the page. |
| `node_version` | Node is older than 22. | Install Node 22 or later. |
| `driver_error`, `error` | An unexpected failure. | Run `doctor`, and read `driver.log`. |

## Network

The driver records each request that the page makes, from the start of the driver. It keeps the last 500 app requests (document, fetch, XHR, WebSocket, EventSource) and, in a separate list, the last 500 other requests (scripts, styles, images, fonts). A dev server can load hundreds of modules on each page, and they cannot push the app's calls out.

```sh
qavo browser network --last-action      # the requests that the last action made
qavo browser network --failed           # all failed requests
qavo browser network --filter /api/orders
qavo browser network 42                 # one request with its bodies
```

```json
{ "ok": true, "requests": [
  { "id": 42, "method": "POST", "url": "http://localhost:5173/api/orders", "type": "fetch", "status": 500, "durationMs": 55 }
], "cursor": 44 }
```

| Field | Meaning |
| --- | --- |
| `id` | The number to pass to `network <id>`. Requests and console messages share one sequence. |
| `type` | The resource type: `document`, `fetch`, `xhr`, `websocket`, `eventsource`, `script`, `stylesheet`, `image`, `font`, and others. |
| `status` | The HTTP status. |
| `failure` | Why the request did not complete, for example `net::ERR_CONNECTION_REFUSED`. `net::ERR_ABORTED` means that the request was canceled. It is not listed by `--failed`. |
| `durationMs` | The time from the request to its end. A request with `pending: true` has not ended. |
| `cursor` | The last id so far. Pass it as `--since <cursor>` to list only newer entries. |
| `omitted` | The count of matches before the last `--limit` entries. |

Options: `--failed` lists only failed requests. `--filter <text>` keeps URLs that contain the text. `--all` adds scripts, styles, images, and fonts, which are left out unless they fail. `--last-action`, `--since <cursor>`, and `--limit <n>` (default 50) select the range.

`network <id>` adds `requestContentType`, `requestBody`, `responseContentType`, and `responseBody` for text types (JSON, text, XML, form data). Each body is cut at 4000 characters, with `requestBodyTruncated` or `responseBodyTruncated`. A response body can be lost after the page navigates. Headers are never shown, because they can hold tokens and cookies.

## Console

The driver records console messages and uncaught page errors. It keeps the last 500.

```sh
qavo browser console --level error
qavo browser console --last-action
```

```json
{ "ok": true, "messages": [
  { "id": 43, "level": "error", "text": "Save failed: Database is down", "location": "http://localhost:5173/src/orders.tsx:27" },
  { "id": 44, "level": "pageerror", "text": "TypeError: Cannot read properties of undefined (reading 'total')", "location": "at OrderTotal (http://localhost:5173/src/total.tsx:12:9)" }
], "cursor": 44 }
```

The levels are `log`, `info`, `debug`, `warning`, `error`, and `pageerror`. `--level error` lists `error` and `pageerror`. `--level warning` adds `warning`. The default is `all`. Each text is cut at 500 characters. The browser's own "Failed to load resource" errors are left out, because `network` shows those requests.

## Eval

`eval` runs one JavaScript expression in the page and returns its value as JSON. Use it to read what a snapshot does not show:

```sh
qavo browser eval "localStorage.getItem('theme')"
qavo browser eval "getComputedStyle(document.querySelector('main')).display"
qavo browser eval "document.querySelectorAll('[data-testid=order-row]').length"
qavo browser eval --file /tmp/read-cart.js
```

```json
{ "ok": true, "value": "dark", "pageChanged": false }
```

- A promise is awaited for 10 seconds at most.
- An element becomes a short tag, such as `"<h1>"` or `"<input#email>"`. A cycle becomes `"[circular]"`. A `Map` becomes an object, and a `Set` becomes an array.
- A value over 20000 characters comes back as `valueText` with `truncated: true`.
- For statements, wrap them in a function: `(() => { const rows = document.querySelectorAll('tr'); return rows.length; })()`.

`eval` is for reading, not for acting:

- It passes no guards, and it does not update the fingerprint that actions check.
- If the expression changed the page, the result has `pageChanged: true` and a `warning`. The next action is then refused as `stale` until you take a snapshot.
- Do not use `eval` to do the step that you verify. A check that submits a form through `eval` proves nothing about the UI that a user sees.

## Credentials

- A password field accepts text only from `--env NAME`. The value comes from the shell environment or from `.env` in the current directory. The value never passes through the agent's context.
- No output shows a password value or an `--env` value. Each value typed with `--env` is replaced by `***` in each reply: snapshots, action results, `network`, `console`, `eval`, and errors, also in its URL-encoded form. This is a text match: a short or common value is also replaced where it is part of a URL, a name, or an option value.
- An action result never repeats the typed text. A later snapshot shows the value of a field that you filled with a literal text.
- A screenshot shows the page as it is.
- `network` never shows headers. Request and response bodies can still hold customer data or tokens that the app puts in a body. Treat the output as private.
- `qavo login <url>` opens a browser for a human to log in, then saves the session. It needs a human at the terminal, so an agent cannot run it. The session file has cookies and tokens. Do not read it, print it, or commit it.

## Limits

These are not supported now:

- Drag and drop, also of files onto a drop zone that has no click.
- A control that hover shows with `display: none` or `visibility: hidden`, for example a CSS menu. It is not in the snapshot before the hover, so `hover` cannot find it. A listed parent element can still be hovered.
- A reveal on hover that starts more than 250 ms later. Run `wait element` after `hover`.
- A transparent file input (`opacity: 0`) with no visible label, for example one that lies over a drop zone. It is not listed.
- `upload` of a folder.
- Content inside iframes.
- Acting on a popup. The result reports its URL, and the driver stays on its page. Its requests and console messages are not recorded.
- Typing text into a `prompt` dialog.
- A dialog, popup, or download that starts between two commands. No result reports it.
- A redirect from the server to a host outside `allowHosts`. The block applies to the first URL of a navigation.
- Text and controls inside a shadow root. `wait` does not see them.
- Clicking at a screen position (`click-xy`), and acting through a CSS selector. This is on purpose: each action goes through a snapshot index and the guards. `eval` can read the page, but it is not an action.
- Performance traces and metrics.
