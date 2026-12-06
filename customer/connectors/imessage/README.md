# Text message connector

The connector starts off. The owner turns it on through the customer loop.
It reads the local macOS Messages database with the access already granted
to the calling terminal or runner in macOS Privacy & Security settings.
Python 3.9 or later and the macOS system sandbox are required. It never sends,
changes Messages, starts a sign-in or enables itself. On other systems it
returns unavailable without opening a database.

Run `customer/connectors/imessage/read` from the plugin checkout with one
[connector request][loop] on standard input. It reads new incoming messages
from direct conversations with exactly one verified iMessage identity. Handles
must match the source exactly. It emits one [transcript][context] per
message, with secrets redacted and attachment IDs only, then a connector run.
It returns cursor candidates to the pass. The pass saves read positions only
after it verifies the private write. The connector writes no transcripts,
database copies or cursors.

The reader opens SQLite in read-only mode, including its existing WAL when
SQLite can read it, with a macOS sandbox denying file writes and network and
Apple-event sends. It reads plain text and the length-prefixed UTF-8 string
from the supported [Messages typedstream body][typedstream]. If a saved message
is gone, the reader resumes at that conversation's oldest remaining incoming
message. An empty conversation keeps its saved position while the reader
continues to other verified conversations. An unsupported body, ambiguous
cursor or incomplete read yields no messages and returns the original
positions. The pass can retry an incomplete read with the same request.
When the database cannot be opened, the connector gives one line about the
access needed. No customer text appears in diagnostics.

Run the offline proof with
`python3 -I customer/connectors/imessage/test_reader.py`. It uses an invented
SQLite store. The real Mac permissions and store are verified by
[OpenWiz #4908](https://github.com/openwizdev/OpenWiz/issues/4908).

[loop]: https://github.com/openwizdev/OpenWiz/blob/main/contracts/customer-loop.v1.md#the-connector-request-and-run
[context]: https://github.com/openwizdev/OpenWiz/blob/main/contracts/context-engine.v1.md#transcript
[typedstream]: https://chrissardegna.com/blog/reverse-engineering-apples-typedstream-format/#solving-the-mystery
