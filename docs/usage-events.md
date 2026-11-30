# Usage events

Optional counts that answer "does mail flow, and do people get through sign-in?" without reading logs or mail.

## What is counted
One Workers Analytics Engine data point for each web request and each inbound message, plus, when the Microsoft 365 mirror is on, one per outcome for each scheduled pull. The dataset lives in your own Cloudflare account. Nothing is sent to the Stanchion project or anyone else.

| Source | Name | Outcome | Status class | Numbers |
|---|---|---|---|---|
| Web app, each page or API request that reaches the server (not static files, not internal sub-requests) | the route template, such as `/mail/[id]` (`other` if none) | `ok`; `client` for a 4xx (signed-out visitors, not found); `error` for a 5xx or a thrown error | `2xx` to `5xx` | milliseconds |
| Inbound mail, every message | `mail.inbound` | `handled` (not rejected: stored, held, dropped, a duplicate, or a journal report), `error` (the handler threw), or a reject code | `2xx` or `5xx` (a reject counts as 5xx) | milliseconds, message bytes, a count of 1 |
| Microsoft 365 mirror, each scheduled pull that filed, skipped or failed on at least one message | `mail.mirror` | `filed`, `skipped` or `error` (one data point per outcome that occurred in that pull) | `2xx` for `filed` and `skipped`, `5xx` for `error` | milliseconds the pull ran, bytes 0, the count of messages with that outcome |

`mail.mirror` is separate from `mail.inbound` on purpose: mirrored messages are copied in from Microsoft 365 and never pass the inbound mail handler, so each name counts one thing. Planned: the code that records it is not in the main branch yet.

Reject codes: `invalid_address`, `size_limit`, `unknown_recipient`, `metadata_limit`, `cannot_accept`, `unparseable`, `attachment_count`, `attachment_size`, `attachment_type`, `recipient_limit`, `journal_refused`, `rejected_other` (a reject text we do not recognise).

## What is never counted
Addresses, subjects, message or attachment content, file names, user or session ids, IP addresses, domain or organisation names, free text, query strings and headers. There is no organisation or user pseudonym either.

## Turn it on
Uncomment the `analytics_engine_datasets` block in `apps/web/wrangler.toml` and `apps/email-worker/wrangler.toml` (both may use the same dataset name), then deploy. With no binding nothing is recorded, and one log line says so (see "Log lines").

## Example query
Inbound mail by outcome over the last day (Analytics Engine SQL API):

```sql
SELECT blob2 AS outcome, SUM(_sample_interval) AS messages
FROM stanchion_usage
WHERE blob1 = 'mail.inbound' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY outcome
ORDER BY messages DESC
```

Untested until the first data point lands in your account.

## Log lines
- `stanchion usage: USAGE binding is missing, so no usage events are recorded`: once each time a Worker instance starts without the binding (not once per request). If you meant to turn counting on, the binding is not in effect.
- `stanchion usage: a usage write failed (<ErrorType>)`: at most once a minute, with the error type only, never its text. A failed write never affects the request or the delivery.
