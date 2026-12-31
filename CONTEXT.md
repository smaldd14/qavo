# qavo terms

**Scenario.** A JSON file with a name, a start URL, and an ordered list of steps. A *goal* is a scenario with one step. A *step doc* is a scenario with many steps.

**Step.** One unit of work in a scenario. It has an `intent`, optional `data`, an optional `expect`, and an `actionLimit`.

**Intent.** The plain-language description of what the step must do, for example "Filter the table to open work orders". Jev reads the intent on each decision.

**Expect.** A plain-language statement that must be true after the step, for example "Only open work orders are listed". After `DONE`, one Jev yes/no question checks it against the page.

**Snapshot.** The result of one in-page read: the page URL, title, visible text (capped), the list of elements, and the fingerprint.

**Element.** A visible, enabled control in a snapshot. It has an index, a role, an accessible name, a value, state (`checked`, `selected`, `expanded`), and the operations it allows. It can also have hints (`nth`, `of`, `testId`, `id`, `href`, `inputType`) that tell elements apart. Hints are not in the fingerprint, and no action takes one. A control that only opacity 0 hides is also an element, for `HOVER` only. The page keeps the live DOM node for each index, so code never builds a selector.

**Fingerprint.** A string made from the URL, the form values, and the element list. Code compares it before an action. A different fingerprint means the page changed, and the decision is stale.

**Operation.** The kind of action for one decision: `CLICK`, `TYPE_TEXT`, `SELECT`, `WAIT`, `SCROLL_DOWN`, `SCROLL_UP`, `DONE`, or `BLOCKED`. `UPLOAD` and `HOVER` exist only for `qavo browser`: elements that accept only these never reach Jev.

**Target head.** One Jev choice question for each operation that has candidates (`CLICK_target`, `TYPE_TEXT_target`, `SELECT_target`). All heads run in the same request. Code uses only the head for the chosen operation.

**Guard.** A check just before an action: the fingerprint still matches, the element is connected, visible, enabled, and not covered at its center point, and the URL host is in `allowHosts`. A failed guard refuses the action. It does not retry the action.

**Value source.** Where a typed value came from. `data`: Jev chose a key from `step.data`. `model`: the text model wrote the value. Each typed value in the report has its source.

**Environment reference.** An exact `@env:NAME` value in `step.data`. Code resolves it before execution and treats the result as sensitive. Reports and model requests replace known secret text with `***`. Runs with environment references omit screenshots. The source remains `data`.

**Session.** Browser authentication state saved by `qavo login`. The default path is `~/.qavo/sessions/<encoded-host>.json`, including an encoded port. `--out` overrides it. Runs load sessions only through config `storageState` or `--storage-state`; both accept `~/`.

**Result states.**
- `pass`: every step reached `DONE`, and each `expect` check said yes.
- `fail`: a step reached `DONE`, but its `expect` check said no.
- `blocked`: Jev chose `BLOCKED`, a guard refused too many times, the page stopped changing, or a limit was reached.
- `unclear`: a Jev confidence was below the threshold, or the `expect` probability was between the pass and fail thresholds.

**Run.** One execution of a scenario. It writes `report.json` and screenshots in a private temporary directory by default. `--out` selects a local root with `runs/<id>/` below it. Optional S3-compatible uploads copy only the report and its referenced screenshots. Output does not depend on the target repository.

**Scenario draft.** A scenario that code builds from the structure of the input, before the user approves it. Code copies each step intent and `expect` from the input text. No model writes or changes them. Input text that does not become a step is shown as a note.

**Scenario authoring.** The `qavo scenario new` command asks for the start URL first, then reads pasted text, a `.txt` file, or a `.docx` file. It shows the drafts and writes ordinary scenario JSON files after confirmation. It does not call a model, run scenarios, or resolve environment references.

**Driver.** A long-lived process that owns one browser page for `qavo browser` commands. A coding agent sends it one command at a time, for example `snapshot`, then `click 7`. The driver holds no model. It records the page's requests, console messages, uncaught errors, dialogs, popups, and downloads, and each action result reports those that the action caused. Each driver has a name and a directory `~/.qavo/drivers/<name>/` with its socket, log, and screenshots.

**Skill.** The `skills/qavo-browser/` folder. It tells a coding agent when and how to use `qavo browser`. `reference.md` in it is the full reference for commands, fields, and error codes.

**Verification skill.** A `verify-<app>` skill in an app's repo, made by `create-verification-skill`. It tells an agent how to bring up that app, which features a change touches, and how to check them with `qavo browser`.

**Feature map.** The `references/features/` folder of a verification skill: a `README.md` table and one file for each feature, with its code paths, steps, checks, gotchas, and the commit where an agent last drove it.

**allowHosts.** The hosts that the browser can visit. A navigation to another host stops the step as `blocked`.
