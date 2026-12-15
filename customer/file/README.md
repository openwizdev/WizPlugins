# Customer loop filer

`customer/file/file` turns one verified customer bug item into either a linked
open issue, a new public issue with exactly the `from-a-user` label, a held
first-issue decision, or a private GitHub security advisory. It implements the
filing contract in
[`contracts/customer-loop.v1.md`](https://github.com/openwizdev/OpenWiz/blob/main/contracts/customer-loop.v1.md).

## Usage

Pass one `bug-item` JSON record (`openwiz.customer-loop.v1`) on standard input:

```sh
customer/file/file < bug-item.json
```

It prints one JSON record per line on standard output: `privacy-gate` (when the
gate ran), `security-route` (when routed to a private advisory), and
`filing-result`. Exit codes: `0` (`filed`, `linked`, `held`), `2` (invalid
input, no effect), `7` (`refused`), `8` (`uncertain`, reconcile by reading),
`1` (other failure).

## Configuration

- `OPENWIZ_PRIVACY_LITERALS`: required path to the owner's privacy literals
  file (one literal per line, non-empty). Missing, empty, or unreadable files
  refuse under `literals-unavailable`.
- `OPENWIZ_TOKEN_SERVICE` and `OPENWIZ_TOKEN_SERVICE_ROUTE` (`local` or
  `pairing` with `OPENWIZ_TOKEN_SERVICE_READBACK=passed`): optional owner-side
  token service (`openwiz.token-service.v1`) for App-first public issue filing.
  When unset, unavailable, or for private security advisories, the filer falls
  back to the owner's signed-in `gh` login and records that identity.

## Offline proof

```sh
python3 -I customer/file/test_file.py -v
```
