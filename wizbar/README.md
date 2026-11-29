# WizBar

WizBar is an agent-first Cloudroom sidebar plugin for fleets of agent threads,
version 0.7.0 in the package on `main`. This README describes `main`,
including the sidebar polish added after the 0.7.0 release. It keeps T3 Sidebar's
cards on Pinned, Yours, Snoozed, Muted and Settled shelves. Pinned follows the host's order. Snoozed displays the
soonest wake first. Yours, Muted and Settled start in newest-first order.
v0.3 added richer cards, children on hover, a live running count, drag to pin,
and a `wizbar` CLI with JSON for the sidebar's thread actions. v0.4 added a
Specs section under the list, matrix status marks and a quiet footer with a
hover card. v0.5 fills the Specs section with live data from a specs producer,
matches real fleet thread titles to their spec, shows friendly model and effort
labels, takes the confirmed 0.4 design, splits what needs you into due now and
later, and lets you collapse Pinned, Inbox and Specs. v0.6 sorts the specs by
what needs you, folds finished and idle specs into Quiet, shows which specs are
moving, turns the Inbox into Unread, lets you reorder the sections, makes
Settled one link at the bottom, and keeps the running card steady. v0.7 keeps
eligible active threads in Yours whether read or unread, adds search, sort and
filters, lists the running threads the sidebar can see, and shows GitHub
status notes for other agents in a Cloud agents section. The project lives in
[openwizdev/WizPlugins](https://github.com/openwizdev/WizPlugins).

<img alt="WizBar rendered with synthetic example rows" src="../docs/images/wizbar.png" width="300">

The image shows an earlier render of WizBar's real sidebar component and
compiled styles in a headless browser, with synthetic data and a copy of the
host's chrome around it, not an installed app. CI checks the plugin with fixture tests and a
Chromium regression; neither is a live check. 0.5.0 was installed from source
and run on a real Cloudroom host; no live check is recorded here for 0.6.0 or
0.7.0. See Known limits for what is not covered. The rules and sources are in the [v0.3 sidebar contract](contracts/sidebar-v3.v1.md) and the
[v0.4 specs section contract](contracts/specs-section.v1.md).

## What v0.7 changes on main

- **Yours: nothing gets lost.** Yours keeps active, unpinned top-level threads in the chosen project whether
  they are read or unread. It also shows eligible threads with something new in
  themselves or a hidden child. The ordinary list leaves out threads matched to
  a spec, fleet wakes and recognised `launch-fleet` loop titles. Search can
  still find them. The section remembers its order and whether it is collapsed. Saved `unread` and `inbox` keys
  both carry over as `yours`.

  Use the picker on the Yours rule (shown on hover or focus) to sort by Newest, Last activity, Status,
  Harness, Model or Effort. Status and harness filters are saved with your sort.
  When they hide rows, the rule shows how many remain and offers Clear filters.

  WizBar uses the host search box to match the title or first prompt, including children.
  Combine free text with `harness:<id or name>`, `model:<text>`, `effort:<level>`
  and `status:<working|needs-you|failed|unread|idle>`. Quote values with spaces,
  as in `harness:"Claude Code"`. Active, unpinned matches appear in Yours
  if they also pass its saved filters.
  Pinned, snoozed, muted and settled matches stay on their shelves.
- **The running card shows the running threads the sidebar can see.** The card opens with one live running count, awake, starting and asleep totals, and each harness's name beside its logo and count, then scrolls through those threads with a quiet right-aligned model column. Specs follow the sidebar's sort, with `Other` last. Click a group heading to fold or open it for the session. Untitled rows show a role and ticket when the fallback names one, or the harness name otherwise. The current heading stays visible as you scroll, and a fade shows when more rows are available. The card lists live GitHub status notes for agents the sidebar cannot match. These rows show the note's harness and model and open its issue or pull request. The card reports their count separately as `N on GitHub`. `wizbar stats --json` reports the same rows in `unseen`.
- **Cloud agents.** The sidebar lists GitHub agents with no matching desktop thread. It starts after Pinned and can be moved or collapsed. Working and asking agents with live notes appear first and count in the header. Done or stopped agents updated in the last 30 minutes follow by most recent update; older done or stopped agents and lapsed agents fold into one quiet `N earlier` line that opens in place. Names link to GitHub. `wizbar agents [--json]` lists the same rows; its JSON puts recent agents in `rows` and the folded older ones in `earlier`. The host's desktop thread list leaves out agents that run in their own cloud sandbox (such as Antigravity), so WizBar reads them from GitHub: live `openwiz:status v1` notes, and optionally a fleet's run map (`--run-map`), whose thread ids tell which agents the desktop cannot see. Rows show the role, the repository and ticket, the model in plain words (for example `Neon · Medium` or `Sol 6.2 · Medium`), the state and the last activity, and open the pull request, or the ticket when the note names none. The card ends with a plain line that agents in their own cloud sandbox may be missing.
- **The producer** writes `.openwiz/agents.v1.json` beside the specs files, with its own 20-request budget after the specs scan. To fill Cloud agents, add a `--repo` for each product repository and, optionally, `--run-map 'owner/name#<comment id>'`.
- **A calmer thread view.** A new setting, Composer footer, hides the bar under
  the thread composer on pinned threads or everywhere (`wizbar footer`). The host
  has no API for that bar: WizBar matches its `data-follow-up-composer-footer`
  attribute from a content script, and while WizBar's thread list is not on
  screen the bar may show again (#246).
- **CLI.** New `wizbar threads` (search, sort and filters, `--all`), `wizbar agents` and `wizbar footer`; `wizbar section` takes `cloud` and `yours` (and still `unread` and `inbox`).
- **Settings kept.** Every 0.6.0 setting reloads into 0.7.0 unchanged; a stored `unread` section reads as `yours`, and a stored order without `cloud` gets it after Pinned. New keys: `threadsSort`, `threadsFilter` and `composerFooter`.

## What v0.6 changes

- **Sections you order.** In 0.6 the default order was Pinned, Specs and Unread (now Yours).
  From 0.7, Cloud agents is added after Pinned.
  Drag a section by the faint grip on the left of its header, or focus its
  header and press Alt+Up or Alt+Down. The order is saved in `sectionsOrder`.
  Snoozed and Muted stay below the sections.
- **Settled** is not a section any more: one quiet `Settled N` link at the
  very bottom of the list opens it, and a search shows its matches.
- **Specs sort by what needs you.** Default order: specs with a ticket due
  now first, then the other unfinished specs, then finished ones, each group
  most recently active first. A small picker at the right of the Specs rule
  appears on hover or focus and offers Needs you first, Recently active, Closest to done (highest done
  share, then fewest tickets left) and Newest (the specs file's order, within
  the main list and within Quiet: the producer lists each bound repository's specs newest first, one repository
  after another in the bound order, so across repositories an older spec can
  come before a newer one). The choice is saved in `specsSort`. A spec's activity is the
  newest of its tickets' last activity, their close times and its running
  agents' updates; a spec with none of these sorts last.
- **Quiet.** A spec with nothing due now folds into Quiet if it is finished or
  its last recorded activity was more than 3 days ago. Those specs go into
  one collapsed `Quiet N` group at the bottom of the Specs section, in the
  same order; open it like a spec, and
  its open state is remembered. `Specs N` counts the specs outside Quiet. A
  finished spec is no longer hidden: it is a quiet row, the running card names
  it, and `wizbar spec` accepts it like any other spec. A spec shows open only
  while it has running agents, so `wizbar spec <n> --open` on a finished spec
  with none saves the choice and reports `"open":false`. Only a spec with no
  tickets is hidden. The Quiet group itself opens from the sidebar only.
- **What is moving.** The dot of a ticket whose agent is working (not
  reviewing, not failed) breathes, unless the ticket is done or in review: one
  soft pulse every 2 seconds, every breathing dot in step. A review dot keeps a
  steady ring even while a working agent names its ticket, a done dot stays
  still, and a building ticket no agent is working on is a still ring. The breath stops under reduced motion and pauses while the
  sidebar is hidden or off screen. A spec with no running agents and nothing
  due now shows its name in the muted text colour.
- **A steady running card.** While the card is open, its rows stay in place,
  keyed by thread. Each thread's model and effort is kept for the session and
  shows at once. It is read again for a thread new to the running list, or
  when its last read is at least 5 minutes old (60 seconds when the card is
  reopened). While the card is open, a thread whose last read failed is read
  again once that read is 30 seconds old; these timed reads go out together,
  at most one batch a minute. A failed read never replaces a known label. A thread that stops running fades in place,
  and threads that left are removed together at most once every 3 seconds.
  Through a brief gap, `N running` keeps its last count; after 5 seconds it is
  marked last known while the card is open, and hidden once it is closed.
- **The producer** adds each ticket's last activity (`updatedAt`, from the
  issue's `updated_at` in the answer it already reads, no added requests) to
  `specs.v2.json` only; `specs.v1.json` is unchanged. WizBar 0.5.0 does not
  accept the new field, so it reads the v1 file instead, where later tickets
  count as needing you.
- **CLI.** `wizbar specs` takes `--sort <needs-you|recent|closest|newest>`
  (without it, the saved sort), lists quiet rows last, adds `sort` to the JSON
  and `quiet` and `activityAt` to each row, and ends a quiet row's text with
  ` · quiet`. `wizbar section` takes `yours` and also accepts `unread` and `inbox`. The sort picker, the section order, the Quiet group and the
  Snoozed, Muted and Settled shelves' open state have no command.
- **Settings kept.** Every 0.5.0 setting reloads into 0.6.0 unchanged; the
  two new keys, `specsSort` and `sectionsOrder`, start at their defaults.

## What v0.5 added

- **Specs.** Under the thread list, a rule such as
  `Specs 24 · 5 tickets need you (3 specs)`, or `Specs 24 · 5 for you` when the
  full sentence does not fit; it counts only tickets due now. Then one row per
  running spec from the bound factory's specs file. A row leads with a chevron
  when the spec has running agents, then its name; on the right, "K needs you",
  `· N later` and `N done · 1h` (read as "N done in the last hour"), then
  done/total. At narrow widths the recent-done note gives way first, then the
  later note. One dot per ticket
  sits on the line below: done, done in the last hour (a brighter done dot),
  building (a ring, breathing from 0.6 while its agent is working), review (a
  ring), needs you (solid warning), later (a hollow ring), held (a grey ring),
  not started. From 0.6 finished specs are quiet, not hidden. A
  missing, malformed or stale specs file shows "Specs unavailable", never zero
  (with two files, only when neither is ready; see the producer below).
- **Due now and later.** Only an open ticket labelled `ready-for-human` splits:
  due now (needs you) when it has no open blockers, later when it has open
  blockers. A blocked ticket in any other state keeps that state. Only due-now tickets count in
  the rule and in "K needs you"; later tickets show as hollow rings and
  `· N later`, and `wizbar specs` reports both. When WizBar selects a legacy v1
  specs file, there is no separate later state. The producer folds those
  tickets into needs you in its v1 output.
- **Colours.** Done dots use the host's success colour, or a neutral when the
  theme has none. Section rules use the neutral border colour. The done note
  uses the host's text colour. The warning colour marks needs you; a later ring is the warning
  hue at partial strength, never solid.
- **The specs producer.** Nothing in Cloudroom writes the specs file, so
  WizBar ships a small producer (`tools/specs-producer/`) that writes it from
  GitHub through your local `gh` login, REST only. It writes both
  `.openwiz/specs.v2.json` (with the later state) and `.openwiz/specs.v1.json`
  (as before, for an older WizBar), both or neither. WizBar uses the one that is
  ready when only one is; when both are ready, the newer `generatedAt` wins,
  v2 on a tie; when neither is ready, it shows "Specs unavailable". So the
  producer and WizBar can be upgraded in either order. `--gh`
  names the `gh` to run (default: `gh` on `PATH`). Each run is one complete
  specs scan, all or nothing, with up to 59 requests. After writing both
  specs files, it uses a separate 20-request budget to write
  `.openwiz/agents.v1.json`. Repeat `--author <login>` to set record authors
  or use each repository's `Record authors` row in `docs/agents/fleet.md`.
  Pass `--repo` for each product repository and optionally
  `--run-map 'owner/name#comment-id'` for a GitHub run map. The producer uses
  its existing `gh` login. A private run map needs the `repo` scope.
  A failed author or notes read, including a notes scan that runs out of
  requests, keeps the last agents file. If only the optional run map fails,
  the producer still writes the notes.
  The [agents file contract](contracts/agents.v1.md) describes the format. Unchanged pages cost
  nothing against GitHub's rate limit, by ETag, and the run line reports how
  many requests came back 304 unchanged. Run it every 10 minutes as a systemd user timer; how to run
  it once, install the timer, remove it, and how many specs fit in 59 requests
  are in the [specs producer README](tools/specs-producer/README.md).
- **Host file reads.** WizBar reads the specs files and the factory's files
  from the host by absolute path: the bound factory's root joined with the
  file's relative path. Specs and Cloud agents need exactly one factory in
  the plugin's **WizDeck factories** setting (`wizdeckFactories`).
- **Collapsible sections.** Click the Pinned, Cloud agents, Specs or Yours
  header to collapse or expand it; every section starts expanded. The state is
  saved in the plugin setting `sectionsCollapsed`, so it is remembered. While a
  search is active, Pinned and Yours show their matches even when collapsed,
  and their headers do nothing. `wizbar section` does the same from the CLI.
- **Open a spec.** Click a spec to open it in a raised panel with its running
  builders and reviewers; specs start collapsed and each one's open state is
  remembered. Real fleet titles match their spec: `#<N>: …` is ticket N's
  builder, `Review #<P> at <sha>` reviews the ticket whose pull request is P,
  and the children of `Fleet #<S>: …` belong to spec S (the fleet thread
  itself is not listed); the older `Role · CODE: …` form still matches. An
  agent row reads
  `Builder · EN3:` dimmed, then the task, then its age; its second line is the
  harness logo and the model and effort.
- **Model and effort** in friendly words: `Opus 5.5 · High`, `Sol 6.1 · XHigh`,
  from the host's resolved execution options for the thread, whatever source
  the host names for them. When the host answers with no options, the model
  comes from the thread's context snapshot and effort is left out. On cards
  they are quiet text. An unknown model is shown as it is; a missing one is omitted,
  never guessed. JSON keeps the raw ids and adds `modelLabel`.
- **Matrix marks.** A quiet 3 × 3 mark on each running agent row, the footer
  and its card: working is one light chasing round the ring, checks running
  pulses the middle row, reviewing lights the corners and centre, needs you is
  all warning, failed is a red X, done is all the done colour, idle is the
  centre only.
  No mark uses the accent colour. Reduced motion shows the still pattern.
  Thread cards show no mark.
- **Shelves.** Pinned, Cloud agents, Yours, Snoozed and Muted use the same
  neutral rule as Specs. A parked shelf reads `Snoozed 4` with no chevron; a click
  still opens it. A running card shows its age (`now`) in the corner.
- **Footer.** No bolt: a matrix mark and `6 running`, counting threads, never
  subagents. On main the line also shows nonzero waiting and GitHub counts
  when there is room. Hover or focus it for a raised card above the footer:
  named harness counts rather than a bar, a waiting line only when needed,
  and running threads grouped by spec with their marks and model · effort.
  The Cloud and Local split sits at the bottom. A click (or Enter or
  Space) pins the card open and another unpins it; Escape closes it; clicking a
  thread in the card opens it.
- **GitHub** is a quiet hover mark that opens the spec issue or the agent's
  pull request.
- **Theme.** Every colour is a host theme variable, so WizBar follows the
  Cloudroom theme you use; a literal colour appears only as the fallback for a
  missing variable.
- **CLI.** `wizbar specs`, `wizbar spec <n> --open|--close`,
  `wizbar section <pinned|cloud|specs|yours> --collapse|--expand`, the extended
  `wizbar stats` and the read-only `wizbar models <id>... [--raw]` return what
  the sidebar shows, as JSON with `--json`.

The matrix status idea is credited to Conductor's workspace status matrix
(Conductor changelog 0.85.0 to 0.96.0); idea only, no code or artwork.

## What v0.3 added

- **Cards.** v0.3 added issue numbers, pull request links and child counts.
  On `main`, cards show the title, status and age on one line and the details
  on a second line. WizBar reads the pull request from the host's sidebar
  state and displays a link when available. It reads the issue number from a
  `room/<N>-…` branch. An issue number on its own is plain text. Child counts
  appear when nonzero. The branch, or the machine name when there is no branch,
  appears on hover or keyboard focus. The details include model and effort
  when available.
- **Children.** Hover or focus the child count to list the children with
  status, title and age, in spawn order; click one to open it, or open the
  parent. In the thread header, the parent's children chip is off by default
  and a child's chip back to its parent is on by default; each has a setting.
- **Running count.** A slim "N running" line stays below the list. A thread is
  running when it has runtime work and is not waiting on you. (v0.3's footer
  bolt and stats panel became v0.4's hover card above.)
- **Drag to pin.** Drag a card into Pinned to pin it, out to unpin it, or
  inside Pinned to reorder it; Alt+Up and Alt+Down do the same from the
  keyboard. WizBar uses the host's own pins and pinned order. Yours
  defaults to newest first; use its picker to change that.
- **Settings.** Switches for the list-bottom count, Cloud/Local row icons and
  the two header chips.

## Install

**From the [BB Marketplace](https://getbb.app/marketplace/wizbar):**
[0.7.0](https://github.com/openwizdev/WizPlugins/releases/tag/wizbar/v0.7.0)
is the latest release. The listing uses the `^0.7.0` range, as does this
repository's [marketplace entry](../marketplace/wizbar.json).

**From source.** These steps were run for 0.5.0 on a real Cloudroom host for
its live check: build, install, reload, and an upgrade from 0.3.0 that kept
WizBar's settings. No live check is recorded here for 0.6.0 or 0.7.0. The
steps below use `main`; add `--branch wizbar/v0.7.0` to `git clone` to build
the released version instead.
The 0.6.0 to 0.7.0 settings reload is proved by a fixture test
([`src/upgrade-060.test.ts`](src/upgrade-060.test.ts)). `room-cli plugin build .` builds the plugin into `dist/`.
To fill the Specs section, set one factory in **WizDeck factories** and run the
[specs producer](tools/specs-producer/README.md) for that factory. The
desktop CLI's help supplies these preparation commands. Read the
[install and rollback kit](https://github.com/openwizdev/WizPlugins/issues/9#issuecomment-6768833446)
and current desktop help before running them.

```sh
git clone https://github.com/openwizdev/WizPlugins.git
cd WizPlugins/wizbar
npm ci
room-cli plugin build .
room-cli plugin install .
room-cli plugin list
```

Developers can run `npm run test:browser` to run the running card's Chromium
regression and the footer card tests, as CI does. It uses Chrome or Chromium when available (or `CHROMIUM_PATH`) and
skips with a message otherwise unless `WIZBAR_REQUIRE_BROWSER=1` is set
(as in CI). `WIZBAR_BROWSER_EVIDENCE=1` saves screenshots under
`docs/evidence/wizbar-0-7/r1/`.

Record the current sidebar settings first. Select WizBar in
**Settings → Appearance → Sidebar**, or use
`room-cli settings ui set sidebar.threadListProvider "<wizbar-plugin-id>"`
with its ID from `plugin list`. Change `sidebar.navigationProvider` only if
T3 Sidebar is selected there. Keep T3 Sidebar installed until replacement is
accepted. Follow #9 for disabling it and rollback. WizBar imports no T3 parked
rows. Separate runtime IDs and data still need live verification.

## CLI

The registered namespace is `wizbar` (`room-cli wizbar …`). The commands
cover these sidebar actions: settle, unsettle, snooze, unsnooze, mute,
unmute, pin, unpin and move a thread; list a thread's shelf and its children;
read the running card (`stats`) and the specs (`specs`, in any sort with
`--sort`, without saving it); open or close one spec (`spec`); and collapse or
expand Pinned, Cloud agents, Specs or Yours (`section`, with `unread` and
`inbox` as aliases for Yours). There is
no command for the Specs sort picker, the section order, the Quiet group, or
opening the Snoozed, Muted and Settled shelves. Every command takes `--json`;
the [parity test](src/cli-parity.test.ts) checks the thread-action commands
and each registered command's `--json` flag. It also compares `children`
and `stats` JSON with the hover list and running card on the same fixtures.
The row menu's host-owned items are excluded by name (below). For shelf, pin, move and children commands, use `--` to end options
before literal IDs.

```text
wizbar settle <id>... [--json]
wizbar unsettle <id>... [--json]
wizbar snooze <id>... --until <time> [--json]
wizbar unsnooze <id>... [--json]
wizbar mute <id>... [--json]
wizbar unmute <id>... [--json]
wizbar list <id>... [--json]
wizbar pin <id>... [--json]
wizbar unpin <id>... [--json]
wizbar move <id> (--before <id> | --after <id> | --first | --last) [--json]
wizbar children <id> [--json]
wizbar stats [--json]
wizbar agents [--json]
wizbar footer <show|pinned|all> [--json]
wizbar specs [--sort <needs-you|recent|closest|newest>] [--json]
wizbar spec <n> (--open | --close) [--json]
wizbar section <pinned|cloud|specs|yours> (--collapse | --expand) [--json]
wizbar models <id>... [--raw] [--json]
wizbar threads [--search <text>] [--sort <newest|activity|status|harness|model|effort>] [--status <s>] [--harness <h>] [--model <m>] [--effort <e>] [--all] [--json]
```

`wizbar threads` lists Yours across projects using the saved sort and
filter, not the sidebar's project picker. With `--search`, it considers
active, unpinned matches even if they would normally be hidden from Yours.
Flags override the saved sort and filters for the invocation. Use
`--status all` or `--harness all` to clear a saved filter for that run.
`--all` includes pinned threads and children on the active shelf, leaves out
parked and archived threads, and ignores the saved Yours filter. It still
applies explicit `--status`, `--harness`, `--model` and `--effort` filters and
uses the saved sort unless overridden.
JSON includes the row's IDs, title, section, status, harness, model, effort,
timestamps and unread state. Invalid arguments exit 2.


**Exit codes**, every command: `0` success; `1` any thread or the whole command
failed; `2` usage error. For `models`, a failed host read gives
that thread a null model and effort with exit `0`, so check the returned
fields. With `--raw`, the per-thread error status comes from the default
execution-options read. If that read returns null and the context fallback
fails, `contextModel` is null and has no separate error status.
`agents` also exits `0` when its read returns `{"status":"unavailable"}`;
check the status before treating it as a list.
A usage error with `--json` prints
`{"error":{"code":"usage","message":"<usage>"}}`.

**Per-ID commands** (`settle` to `unpin`) handle each ID on its own: one
failure never hides the others, and gives exit 1.

- `settle`, `unsettle`, `snooze`, `unsnooze`, `mute`, `unmute` and `list`
  print `{"results":[{"threadId","ok":true,"shelf","snoozedUntil"}]}`; a
  failed ID is `{"threadId","ok":false,"error":{"code","message"}}`. `list`
  reports the resolved shelf and snooze wake time.
- Only `snooze` takes `--until`: a future ISO timestamp with a timezone, or a
  sidebar preset `hour`, `evening`, `tomorrow` or `next-week`. `evening`
  is available only when the evening wake time is more than an hour away.
- `mute` is the running-thread exception for keeper-selected fleet work: it
  needs a running, unpinned thread with no pending input or failure. A
  question, failure or stopped work with newer unread attention returns the
  thread to the active list, where Yours applies its usual rules;
  `unmute` undoes it. See the
  [mute contract](contracts/mute.v1.md).
- `pin` and `unpin` report the resulting `pinned` boolean for each successful
  thread. For example, a successful `unpin --json` returns
  `{"results":[{"threadId":"example-thread","ok":true,"pinned":false}]}`.
  A successful `pin` returns the same shape with `pinned` set to `true`.
  Pinning a pinned thread, or unpinning an unpinned one, succeeds and changes
  nothing.

**`move`** takes one pinned thread and one position and prints
`{"results":[{"threadId","ok":true,"pinned":true,"pinnedOrder":[…]}]}`, the
pinned order read after the move. Its errors include `not_pinned` and
`invalid_anchor`.

**`children <id>`** prints the thread's children, oldest first:

```json
{"parentThreadId":"thr_example_p","children":[{"id":"thr_example_c","status":"working","title":"Example child","model":null,"effort":null,"updatedAt":1794484800000}]}
```

Status is the first of `waiting`, `failed`, `working`, `unread`, `idle` that
holds. An unknown ID prints `{"error":{"code":"unknown_id",…}}` with exit 1.

**`stats`** prints the hover card's data: 0.3's numbers at `version: 2`, plus
the harness split, awake/starting/asleep counts, and each observed running
thread with its matrix state, visible spec, model and effort (null when the
host gives none). `unseen` reports unmatched GitHub agents separately. For
example, with one running child, one waiting thread and no agents file:

```json
{"version":2,"status":"ready","running":{"total":1,"topLevel":0,"children":1,"cloud":1,"local":0,"unknown":0},"waitingOnYou":1,"finishedToday":{"source":"none","count":null},"window":{"timeZone":"UTC","start":1795046400000,"end":1795132800000},"coverage":{"scope":"observable-sidebar","subagents":"not-counted","unseen":"possible"},"harness":[{"providerId":"sample-harness","count":1}],"threads":[{"id":"example-thread","title":"Builder · SP-2: Example work","providerId":"sample-harness","matrix":"working","spec":"example/sample-plans#501","shortName":"Example spec","model":null,"effort":null}],"states":{"awake":1,"starting":0,"asleep":1,"needsYou":1,"awakeByHarness":[{"providerId":"sample-harness","count":1}]},"unseen":{"status":"unavailable","count":null,"agents":[]}}
```

`window` is today in the server's time zone. A thread names a spec only when
the specs file is ready and the spec is visible. Unreadable thread state prints
`{"error":{"code":"state_unavailable",…}}` with exit 1, never a guessed number.

**`specs`** prints the visible spec rows with their running agents, in the
saved sort or the `--sort` given, quiet rows last; the JSON adds `sort`, and
each row `quiet` and `activityAt` (epoch ms or null). **`spec`** saves one
spec's open or closed state, finished specs included, and reports the state the
sidebar shows: a spec is open only while it has running agents, so `--open` on
a spec with none prints `"open":false` with exit 0. An unavailable specs
file prints `{"error":{"code":"specs_unavailable",…,"reason":…}}` with exit 1.

**`section`** collapses or expands one sidebar section, the same as a click
on its header. Collapsing Yours prints `{"section":"yours","collapsed":true}`.
The command accepts `unread` and `inbox` as aliases for `yours`. A failed
settings read or write prints `{"error":{"code":"settings_failed",…}}` with
exit 1 and writes nothing from a failed read.

**`models`** is read-only: each thread's model and effort as WizBar reads
them, `{"models":[{"threadId","model","effort","modelLabel"}]}`, `modelLabel`
only when there is a model. With `--raw`
each item adds the host's raw answer and any context fallback model.

**`footer <show|pinned|all>`** saves the **Composer footer** setting (`composerFooter`, default `show`), matching the select in WizBar's settings page ("Show", "Hide on pinned threads", "Hide everywhere"). It hides the bar under the thread composer by matching the host's `data-follow-up-composer-footer` attribute from a WizBar content script; if that attribute disappears, nothing breaks and the bar shows again. With `--json` it prints `{"composerFooter":"pinned"}`.

The values above are examples. The original JSON shapes and error codes are in
[section 7 of the v0.3 contract](contracts/sidebar-v3.v1.md#7-cli) and
[section 8 of the v0.4 contract](contracts/specs-section.v1.md#8-cli). The [v0.3 live check](https://github.com/openwizdev/WizPlugins/issues/9#issuecomment-6843809613)
covered the CLI and running count in v0.3. The current card and commands still
need a live check.

### Host-owned row-menu items

The right-click menu's Pin and Unpin are `wizbar pin` and `wizbar unpin`. Its
other items call the host's own thread actions, not WizBar's, so they have no
`wizbar` command. The parity test lists each by name, and fails on any menu
item that is neither a command nor listed here.

| Menu item | Agent route |
| --- | --- |
| Archive | `room-cli thread archive`, the host's own command. The help read for this change shows only `--self`; archiving another thread by ID is unverified |
| Mark read / Mark unread | **Gap:** no read-state route ([#60](https://github.com/openwizdev/WizPlugins/issues/60), v0.4). For attention, `wizbar settle` and `wizbar mute` move a thread off Yours; neither changes the host's read state |
| Open in split | None: UI-only host navigation |
| Delete | None: UI-only, and it keeps the host's confirmation |

## Known limits

- A finish time and an issue field are not exposed by the host yet; WizBar
  omits or discloses them.
- The desktop sidebar can omit cloud agents running in their own sandboxes.
  WizBar shows the ones with a live status note from a known GitHub record
  author. Agents without a qualifying note may be missing. If a thread title
  gives only an issue or pull number shared by multiple repositories, WizBar
  may keep the GitHub rows visible and label shared issue numbers with their
  repositories. Subagents do not
  count toward the running thread total.
- Cloud rows carry no branch or pull request in observed host data.
- The v0.3 live check covered pins and its running line. The current footer
  and card layout and rollback to T3 Sidebar are not verified by that check.
  PR badges have appeared inconsistently on real hosts; a missing badge alone is not a WizBar regression.
- No live check is recorded here for 0.6.0 or 0.7.0: the breath, section
  drag, Yours on real threads, the running card's groups and the Cloud agents
  section are proved by fixture and browser tests only.
- Cloud agents are only as fresh as the producer's last run (every 10
  minutes with the suggested timer) and only as complete as the agents' status notes and the run map.
- Yours cannot tell another loop's run from a thread you started: the host
  does not mark loop runs.

## Credit and licence

Derived from Sawyer Hood's T3 Sidebar, copied from `plugins/t3sidebar` at commit
`d3424f24e2cebe91da4e72cb38feb023da808922`. The source tag is
`t3sidebar/v0.1.0` (a different commit from that copied snapshot). WizBar starts
with a fresh history and adds its own changes after the copy.
[Upstream source](https://github.com/SawyerHood/sawyer-plugins/tree/d3424f24e2cebe91da4e72cb38feb023da808922/plugins/t3sidebar).

New OpenWiz contributions are licensed under the Apache License, Version 2.0
(see [LICENSE-APACHE-2.0](LICENSE-APACHE-2.0) and [NOTICE](NOTICE)). Parts
derived from those upstream projects remain under the MIT License. Sawyer
Hood's original notice, copyright line and permission text, is in
[THIRD_PARTY_LICENSES/LICENSE-MIT-sawyer-hood](THIRD_PARTY_LICENSES/LICENSE-MIT-sawyer-hood).
Michael Yong's original plugin notice stays in [LICENSE](LICENSE). All four
files are inside this folder, so a package built from it carries them.
See the [public privacy and attribution audit](../docs/verification/public-audit.md).
