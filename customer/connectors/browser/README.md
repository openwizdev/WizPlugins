# X and LinkedIn browser readers

Both connectors start off (`default: "off"` in `x.manifest.json` and `linkedin.manifest.json`). The owner turns each on through the customer loop and runs a local agent harness against their own signed-in browser session (no cloud browser, stored credentials, or paid API).

## Passive read-only rules

- **Never acts on the account:** only passive inspection of already-open direct-message tabs (`inspect_open_tab`) is accepted. Any mutating or unknown action (`send`, `post`, `reply`, `react`, `follow`, `click`, `type`, `submit`, `open_unread`, `store_secret`, `write_disk`) fails closed with exit `1`, zero transcripts, and unchanged read positions.
- **Already-open verified DMs only:** v1 strictly reads direct messages with verified identities already opened by the owner; unread DMs are never auto-opened, and unverified or group threads are rejected.
- **Stops at sign-in or PIN prompts:** prompts return exit `6` (`waiting-for-owner`) with unchanged positions and never store or type credentials.
- **No message text on disk:** the connector writes nothing to disk; it emits redacted [transcripts][context] and returns updated read positions in its terminal [connector run][loop].

## Supported harnesses and usage

Supported `--harness` / `OPENWIZ_BROWSER_HARNESS` names and their non-interactive invocations:

- `claude-code` (default): `claude -p <prompt> --output-format json --no-session-persistence`
- `codex`: `codex exec --sandbox read-only --skip-git-repo-check --ephemeral --json <prompt>`
- `cursor`: `cursor-agent -p --output-format json --trust <prompt>` (falls back to `agent` when `cursor-agent` is absent)
- `antigravity`: `agy -p <prompt> --output-format json --disable-slash-commands` (with `AGY_CLI_DISABLE_AUTO_UPDATE=true`)

Each harness receives one fixed read-only prompt naming the target source, verified handles, forbidden actions, PIN/sign-in stop rule, and exact JSON reply shape, with standard input closed.

```sh
customer/connectors/browser/read x --harness claude-code < request.json
customer/connectors/browser/read linkedin --harness codex < request.json
python3 -IB customer/connectors/browser/test_reader.py
```

Exit codes follow the [customer loop contract][loop]: `0` read, `1` failed/incomplete read (retry with same positions), `2` bad arguments or request, `4` unavailable harness/session, `5` needs browser access, `6` waiting for owner at PIN/sign-in.

[loop]: https://github.com/openwizdev/OpenWiz/blob/main/contracts/customer-loop.v1.md#the-connector-request-and-run
[context]: https://github.com/openwizdev/OpenWiz/blob/main/contracts/context-engine.v1.md#transcript
