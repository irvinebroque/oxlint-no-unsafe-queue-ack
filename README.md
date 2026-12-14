# oxlint-no-unsafe-queue-ack

Oxlint plugin that flags queue messages acknowledged unconditionally in `finally`, before an immediately following awaited write, or on the same execution path as a `retry()`.

## The Problem

Queue consumers (such as Cloudflare Queues `Message.ack()` / `MessageBatch.ackAll()`) guarantee at-least-once delivery only when messages are acknowledged **after** their side effects succeed and each path gives a message a single clear disposition.

Three common acknowledgment bugs silently drop messages or leave queue state inconsistent in production:

1. **Acknowledging unconditionally in `finally`**: if awaited work inside `try` throws or times out, the `finally` block still calls `msg.ack()`, permanently deleting the unprocessed message from the queue instead of retrying or dead-lettering it.
2. **Acknowledging before committing writes**: calling `msg.ack()` or `batch.ackAll()` right before `await db.batch(...)`, `await kv.put(...)`, or `await stmt.run()` tells the broker the job succeeded before persistence completes. If the write fails or the worker is evicted mid-flight, the work is lost forever.
3. **Reachable `retry()` and `ack()` on the same path**: falling through from `msg.retry()` into `msg.ack()` (for instance due to a missing `return` or `else`) creates conflicting message dispositions that either throw at runtime or silently mask retry intent.

## Problematic Code

### Unconditional acknowledgment in `finally`

```ts
export async function handleMessage(msg: Message) {
  try {
    await processOrder(msg.body);
  } finally {
    // Runs even if processOrder() rejects, permanently dropping the message.
    msg.ack();
  }
}
```

### Acknowledging before an awaited write

```ts
export async function handleBatch(batch: MessageBatch, db: D1Database) {
  const ops = batch.messages.map((m) => buildInsert(db, m.body));
  // If db.batch(ops) fails, the entire batch has already been acknowledged.
  batch.ackAll();
  await db.batch(ops);
}
```

The rule checks immediately following awaited calls to `.run()`, `.batch()`, `.put()`, `.send()`, `.write()`, and `.commit()`.

### Conflicting `retry()` and `ack()` reachable on the same path

```ts
export function consume(msg: Message, isTransientError: boolean) {
  if (isTransientError) {
    msg.retry();
    // Missing `return` — execution falls through to msg.ack()!
  }
  msg.ack();
}
```

It also tracks `const` aliases to the same message receiver (`const copy = msg; copy.retry(); msg.ack()`).

## Safe Alternatives

### Acknowledge only after work succeeds; retry on failure

```ts
export async function handleMessage(msg: Message) {
  try {
    await processOrder(msg.body);
    msg.ack();
  } catch {
    msg.retry();
  }
}
```

### Commit writes before acknowledging

```ts
export async function handleBatch(batch: MessageBatch, db: D1Database) {
  const ops = batch.messages.map((m) => buildInsert(db, m.body));
  await db.batch(ops);
  batch.ackAll();
}
```

### Give each control-flow path one exclusive disposition

```ts
export function consume(msg: Message, isTransientError: boolean) {
  if (isTransientError) {
    msg.retry();
    return;
  }
  msg.ack();
}
```

Or guard cleanup explicitly if `ack()` must run in `finally`:

```ts
export async function handleMessage(msg: Message) {
  let committed = false;
  try {
    await commitOrder(msg.body);
    committed = true;
  } finally {
    if (committed) {
      msg.ack();
    }
  }
}
```

## Usage

Install the plugin alongside Oxlint:

```sh
npm install -D oxlint oxlint-no-unsafe-queue-ack
```

Add it to your `.oxlintrc.json`:

```json
{
  "jsPlugins": ["oxlint-no-unsafe-queue-ack"],
  "rules": {
    "oxlint-no-unsafe-queue-ack/no-unsafe-queue-ack": "error"
  }
}
```

### Programmatic usage

```js
import { rule } from 'oxlint-no-unsafe-queue-ack';

export default {
  meta: { name: 'my-plugin' },
  rules: {
    'no-unsafe-queue-ack': rule,
  },
};
```

## Development

```sh
npm install
npm test
```

## License

MIT © Brendan Irvine-Broque — see [LICENSE](LICENSE).
