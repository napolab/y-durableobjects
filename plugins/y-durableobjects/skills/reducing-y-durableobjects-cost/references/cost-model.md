# Cost model

Prices of 2026-12-15, beyond what the plan includes. Check the [current prices](https://developers.cloudflare.com/durable-objects/platform/pricing/) before you give the user an amount.

| What                        | Price                      | Note                                                    |
| --------------------------- | -------------------------- | ------------------------------------------------------- |
| Rows written                | $1.00 per million          | Whatever their size. A deleted row counts as well       |
| Duration                    | $12.50 per million GB-s    | 1 second is 0.125 GB-s, about $1.56 per million seconds |
| Incoming WebSocket messages | $0.15 per million requests | 20 messages count as 1 request                          |
| Rows read                   | $0.001 per million         | A thousandth of a written row                           |
| Outgoing messages, `pong`   | Free                       |                                                         |

So a second in which a room cannot hibernate costs as much as about 1.56 rows.

## What the library writes

| What happens                                          | Rows |
| ----------------------------------------------------- | ---: |
| A room is opened and closed without an edit           |    0 |
| The first edit of a room ever, for its table          |   +2 |
| A single edit, and the last client leaves             |    1 |
| 300 edits within a minute, and the last client leaves |   61 |

About every 256 KiB of changes, the whole document is rewritten: 1 row for each 2 MB of it, and 1 for the row it replaces.

## `flushInterval` compared

For one minute of editing. The rows and the seconds with a timer are measured locally, with the tests of the library. The last column is an **estimate**: rows plus 1.56 for each second with a timer. It assumes that a room without a timer costs no duration, and leaves out the time that the messages themselves take. It has not been compared with a real bill.

| Edits             | `flushInterval` | Rows | Seconds with a timer | Cost in rows |
| ----------------- | --------------: | ---: | -------------------: | -----------: |
| 5 per second      |               0 |  300 |                    0 |          300 |
| 5 per second      |            1000 |   61 |                   60 |          154 |
| 5 per second      |            5000 |   13 |                   60 |          106 |
| 5 per second      |           10000 |    7 |                   60 |          100 |
| 1 every 2 seconds |            1000 |   30 |                    0 |           30 |
| 1 every 2 seconds |            5000 |   13 |                   52 |           94 |

## Examples of features

- A `setInterval()` in one room that stays open: 86,400 seconds a day, about 135,000 rows. A busy minute of typing is 61.
- An index on an audit log: 1 more row for each connection, forever.
- An online count sent from the server every 30 seconds: wakes the room 2,880 times a day. With awareness: 0.
