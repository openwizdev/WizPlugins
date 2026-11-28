# WizBar for T3 Code

WizBar opens in T3 Code’s Browser panel. It starts on **Needs you**, with your pinned links and specs that are waiting for you. **Specs** shows the full list, with one dot per ticket and finished or quiet specs grouped under **Quiet**. The rail shows a Needs you count, or a dot below 420 px. The selected view stays in the address and survives a refresh or reload.

## Open WizBar in T3

On the machine running T3, clone WizPlugins and install Node 24. In your factory project, add a project action from **Settings → Projects → Actions** or **Add project script** in thread details.

| Field | Value |
| --- | --- |
| Name | `WizBar` |
| Command | `node /path/to/WizPlugins/t3/board/server.ts --home /path/to/factory-home` |
| Preview URL | `http://localhost:4317/` |

On desktop, enable **Open preview automatically when this action runs**. T3 documents automatic opening as desktop-only in its [project script reference](https://github.com/pingdotgg/t3code/blob/v0.1.13/docs/user/t3-json.md). On the first run, if T3 opens the preview before Node starts listening, use **Reload** after the terminal shows that WizBar is running. Running the action again reuses the board on the same port.

On your phone, connect to the host through T3 Connect and open the board in the thread’s **Browser** tab at `http://localhost:4317/`. T3 streams the tab from the host. **Open on this device** requires the host’s **Preview tunnel** setting. See [T3’s Browser panel guide](https://github.com/pingdotgg/t3code/blob/v0.1.13/docs/user/browser.md) and [remote preview instructions](https://github.com/pingdotgg/t3code/blob/v0.1.13/docs/user/remote-access.md#browser-on-a-remote-environment).

The project action and first-run Reload were checked on Linux with T3 **0.1.13** in the web client during the [prototype](https://github.com/openwizdev/WizPlugins/pull/255). This board’s browser checks use Chrome with synthetic files. Desktop and phone behavior still need the spec’s live check.

## Options

- `--home <dir>` is required. The board reads `.openwiz/specs.v2.json`, `.openwiz/specs.v1.json` and `.openwiz/agents.v1.json` from this directory. Missing, broken and stale reads show as unavailable with a reason.
- Repeat `--pin 'Label=https://example.com/'` for each pinned link. Pins accept HTTP and HTTPS addresses without usernames or passwords. They open in a separate tab.
- Repeat `--repo owner/name` to run WizBar’s [specs producer](../wizbar/tools/specs-producer/README.md) using your existing `gh` session. It runs at startup and every 10 minutes by default. Set the interval with `--every <minutes>`. The producer writes the board inputs. Without `--repo`, WizBar only reads files, so an existing producer can keep them current.
- `--port <number>` defaults to 4317. The board listens on 127.0.0.1. `--refresh <seconds>` sets the page refresh interval, which defaults to 15 seconds.
- `--once` prints a still page with both views for T3’s `html_render`. `--json` prints the board data.

## Try synthetic data

From the WizPlugins checkout:

```sh
demo_home=$(mktemp -d)
node t3/board/fixtures/synthetic.ts "$demo_home"
node t3/board/server.ts --home "$demo_home" --pin 'Docs=https://example.com/'
```

Open `http://localhost:4317/`. For checks, run `npm ci` in `wizbar/` to install the locked tools, then run `npm run typecheck` and `T3_REQUIRE_BROWSER=1 npm test` in `t3/`. The browser tests use an installed Chrome or Chromium. Set `CHROMIUM_PATH` to select one.
