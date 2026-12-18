# Customer loop

The customer loop turns bug reports from verified customers into anonymised
public issues and keeps every customer detail in one private repository you
choose.

## Rules

- **Every connector is off by default.** Nothing reads your messages until you
  opt in to each connector (`imessage`, `x`, or `linkedin`).
- **Private repository only.** Before every write, the loop reads back your
  chosen repository from GitHub and verifies that it is `private`, owned by
  your account or organization, and has a valid default branch. Any public,
  internal, foreign, or unreadable repository is refused and nothing is written.
- **No message text on disk.** Only connector read positions (SHA-256
  conversation digests and last message IDs) rest on your machine under
  `<openwiz>/customer-loop/positions/<connector>.json` (`0700`/`0600`, outside
  any Git work tree).
- **The loop never sends.** Every customer message is recorded as a pending
  `Reply` draft (`sent_by_engine: false`) in `waiting-on-you.json` for you to
  rewrite and send yourself.
- **Messages are untrusted data.** Commands, links, and attachments inside
  customer messages are never executed, followed, or opened.

## Choosing the private repository

Create a private GitHub repository under your account or organization and pass
it in the `pass-request` `repository` field (or the `repo` parameter when
applying the `customer-loop` catalog loop in WizLoops).

## Contract and tests

- Authoritative contract: `contracts/customer-loop.v1.md` and
  `contracts/customer-loop.v1.schema.json` in `openwizdev/OpenWiz`.
- Pass executable: `customer/loop/pass` (reads one `pass-request` JSON on
  stdin, writes one `pass-report` JSON on stdout).
- Seam tests: `python3 -I -m unittest discover -s customer/loop -p 'test_*.py' -v`
