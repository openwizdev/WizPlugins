# Customer loop release closer (`customer/release/close`)

Implements the release-closing command of [`contracts/customer-loop.v1.md`](https://github.com/openwizdev/OpenWiz/blob/main/contracts/customer-loop.v1.md#the-release-closing) (CL6, `openwizdev/OpenWiz#4906`).

## Usage

```sh
OPENWIZ_CUSTOMER_PROJECT=owner/project \
OPENWIZ_CUSTOMER_REPOSITORY=owner/private-customers \
  customer/release/close <MAJOR.MINOR.PATCH>
```

Optional: `OPENWIZ_TOKEN_SERVICE` (and `OPENWIZ_TOKEN_SERVICE_ROUTE=local|pairing` with `OPENWIZ_TOKEN_SERVICE_READBACK=passed`) for App-first public issue writes; falls back to the signed-in owner login and never passes an App token to the private customer repository. Exit codes: `0` done, `1` failure/refused target, `2` usage, `8` uncertain (reconcile by reading on retry), `9` release not published.

## Offline tests

```sh
python3 -I customer/release/test_close.py
```
