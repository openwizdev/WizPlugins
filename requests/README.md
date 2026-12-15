# Request tracker producer

`producer.mjs` builds `.openwiz/requests.v1.json` on a subscriber's machine: one tracker record per subscriber request, following the [subscriber requests contract](https://github.com/openwizdev/OpenWiz/blob/main/contracts/subscriber-requests.v1.md#tracker) (`openwiz.subscriber-requests.v1`, record `tracker`). Node 24, standard library only.

```sh
node requests/producer.mjs [--home <dir>] [--login <login>] [--repo <scope repo>]... [--budget 50] [--deadline-ms 120000] [--record-author <login>]... [--gh gh] [--openwiz openwiz]
```

It reads only public GitHub records, through the subscriber's own signed-in `gh`, with `gh api -X GET` only and at most `--budget` requests per run, and runs `openwiz --version`. It never writes to GitHub. With no `--repo` it reads the three scope repositories. With no `--record-author` it trusts the record authors in each scope repository's `docs/agents/fleet.md`, and skips a scope repository whose file tree on its default branch (one more budgeted read) shows no such file.

## What each stage reads

| Stage | Record |
| --- | --- |
| `submitted` | An issue by the subscriber whose last line is the operation marker. Issues sharing a marker (a retried filing) are one request: the oldest |
| `triaged` | The newest record-author comment with a fenced `json` block holding the contract's `triage` record |
| `building` | An `approved` or `market-item` verdict's ticket with a record-author builder status note (`<!-- openwiz:status v1 -->`) |
| `pull-request` | The one merged, or else the one open, scope pull request that cross-references the ticket and closes it. Two candidates select none |
| `reviewed` | The newest record-author `VERDICT:` at the pull request's current head is `APPROVE` |
| `merged` | The pull request is merged, with its merge commit |
| `released` | The lowest stable `vX.Y.Z` release published after the merge whose tag GitHub's compare shows contains the merge commit (at most five compares) |
| `working-on-install` | `openwiz --version` is at or above that release, for `openwizdev/openwiz` only: the installed version is that repository's stream. WizSkills and WizMarket requests stop at `released` |

Stages advance in order: a stage with missing or unverified evidence stops the request at the stage before. `activity` is the newest record-author status note on the ticket (builder, reviewer or fleet). `diff` is the linked pull request's title, file count, additions, deletions and its three most-changed files. Both are left out when there is no such record.

The ETA is the contract's `eta`: `position × window_days / merged`, labelled `estimate`. No public record attests a queue position yet, so the producer writes `{ "kind": "unavailable", "reason": "unknown-position" }`; it never writes zero days.

## Failure and retry

Every GitHub read is all or nothing. A failed read (a fleet settings file that can't be read is skipped only when the untruncated file tree shows it absent), the request budget or the run's time budget (`--deadline-ms`; one `gh` call may run up to 30 seconds) stops the run with exit 1 and a reason, and leaves the saved file and every other file in `.openwiz/` unchanged. Rerun with the same arguments, or a larger `--budget`. A successful run replaces the file atomically. An unreadable `openwiz --version` is not a failure: `installed_version` is `null` and no request reaches `working-on-install`.

## The file

Synthetic example:

```json
{
  "schema": "openwiz.subscriber-requests.v1",
  "file": "requests.v1",
  "read_at": "2026-12-08T00:00:00Z",
  "login": "synthetic-subscriber",
  "installed_version": "0.2.0",
  "budget": { "limit": 50, "used": 11 },
  "stages": ["submitted", "triaged", "building", "pull-request", "reviewed", "merged", "released", "working-on-install"],
  "requests": [
    {
      "url": "https://github.com/openwizdev/openwiz/issues/10",
      "title": "Synthetic request 10",
      "tracker": {
        "schema": "openwiz.subscriber-requests.v1",
        "record": "tracker",
        "request": { "repo": "openwizdev/openwiz", "number": 10 },
        "stage": "working-on-install",
        "evidence": { "version": "0.2.0", "installed_version": "0.2.0" },
        "eta": { "kind": "unavailable", "reason": "unknown-position" },
        "activity": { "agent": "reviewer", "harness": "Synthetic Harness", "step": "Reviewing the exact head.", "time": "2026-12-02T12:00:00Z" },
        "diff": { "title": "#20: Show the sample configuration", "files_changed": 3, "additions": 40, "deletions": 5, "top_files": ["docs/b.md", "docs/c.md", "docs/a.md"] }
      },
      "stages": [
        { "stage": "submitted", "evidence": { "issue": { "repo": "openwizdev/openwiz", "number": 10 } } },
        { "stage": "triaged", "evidence": { "verdict_comment": 101, "verdict": "approved" } },
        { "stage": "building", "evidence": { "ticket": { "repo": "openwizdev/openwiz", "number": 20 }, "builder_status_comment": 201 } },
        { "stage": "pull-request", "evidence": { "pull_request": { "repo": "openwizdev/openwiz", "number": 30 } } },
        { "stage": "reviewed", "evidence": { "pull_request": { "repo": "openwizdev/openwiz", "number": 30 }, "head": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "review_comment": 301 } },
        { "stage": "merged", "evidence": { "pull_request": { "repo": "openwizdev/openwiz", "number": 30 }, "merge_commit": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" } },
        { "stage": "released", "evidence": { "merge_commit": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "version": "0.2.0" } },
        { "stage": "working-on-install", "evidence": { "version": "0.2.0", "installed_version": "0.2.0" } }
      ]
    }
  ]
}
```

`tracker` is exactly the contract's closed `tracker` record. `stages` lists every reached stage with its evidence, for the timeline. A reader treats a missing file, an unreadable one or an old `read_at` as unavailable, never as no requests.

## Tests

`node --test requests/producer.test.mjs` runs the producer on a fake `gh` and a fake `openwiz` with synthetic records only. No CI job runs it yet: the repository's workflows run WizBar's and T3's suites only.
