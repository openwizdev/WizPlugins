# Offline WizPlugins egress audit

Run `python3 -I tools/egress-audit/audit.py` from the repository root. The existing WizBar test command also runs the audit and `tools/egress-audit/test_audit.py` from the repository root.

The audit follows [OpenWiz SE1b at 87fea7a](https://github.com/openwizdev/OpenWiz/tree/87fea7ac8425193b8a9bd53dee6784a57bfed762/tools/egress-audit) through the [WizSkills copy at bc4ee37](https://github.com/openwizdev/WizSkills/tree/bc4ee37cecb9de121cc4959077f0e2c1dfbf64ea/tools/egress-audit). It reads the pinned policy from [the telemetry contract](https://github.com/openwizdev/OpenWiz/blob/87fea7ac8425193b8a9bd53dee6784a57bfed762/contracts/telemetry.v1.md#egress-allow-list-reasons).

The scanner reads shipped source under `wizbar/` and `t3/`. It includes TypeScript and JavaScript calls, the board's inline browser script, and the configured process and plugin SDK boundaries that may delegate a request. It skips tests, fixtures and dependency or build output directories. Extend the scanner and add a synthetic test when a new transport or delegation form appears.

Each `allowed.json` row names a path, operation, source fingerprint and reason. `owner-started: <operation>` names what the owner started. `opt-in: <settings row>` names the enabled row from the pinned policy. File any breach as its own OpenWiz issue with `needs-triage` and keep it visible in the ledger as `breach: #<issue>`.

The audit reads the saved ledger without confirmation and makes no network request or filesystem write. An unreadable input, invalid reason, duplicate row, unlisted call or stale row exits 1. After restoring an unreadable input, rerun the same command with the same saved ledger.
