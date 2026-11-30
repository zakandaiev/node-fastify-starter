# 31. No quiet hours in alerts

## Status

Accepted

## Context

An alert held back until the morning is a failure nobody fixes during the night. How loud an alert may be at night is
the choice of whoever gets it, and their messenger already lets them make it.

## Decision

- `alert()` of `#core/alert/index.js` sends at once to every channel that is on (`telegram`, `webhook`, `slack`,
  `discord`), whatever the hour.
- Dedupe and throttle hold the noise: the same `dedupeKey` within an hour (`config.alert.dedupeTtl`) is not sent again,
  and each space and class sends one message a minute, counting the rest into the next one.
- An alert that needs no sound says so with `isSilent: true`, as the weekly canary does.

## Consequences

- Whoever wants a quiet night mutes the chat or the channel in their own client.
- A `warning` never takes the throttle window of a `failure`.
