# log

One JSON line per event on stderr or the output a service names, with OpenTelemetry's field names,
for services on Node 22 and up. No dependencies.

```ts
const log = createLog({
	name: 'my-service',
	version: serviceVersionFrom(process.env.OTEL_RESOURCE_ATTRIBUTES)
});
logProcess(log); // an uncaught exception and Node's warnings become lines

log.info('Order shipped', { 'order.id': 'o_1' });
log.error('Payment failed', { 'order.id': 'o_1', error });
```

```json
{"time":"2026-12-18T08:31:00.000Z","level":"info","msg":"Order shipped","service.name":"my-service","service.version":"4f2c…","trace_id":"0af7651916cd43dd8448eb211c80319c","order.id":"o_1"}
```

- `msg` is the fixed name of the event; values go into attributes. `error` becomes
  `exception.type`, `exception.message` and `exception.stacktrace`, with its causes. The message
  says why: it joins the messages of its causes and of the errors an `AggregateError` holds, as in
  `fetch failed: connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127.0.0.1:5432`.
- `inTrace(callback)` gives a request or a job its own `trace_id`, across awaits; outside of one,
  the process's applies.
- Values under names such as `password` or `authorization` and the credentials in a URL are
  masked as `[redacted]`. A service masks more with
  `createLog({ …, redact: { fields: ['email', /memberid$/i], text: [/\btok_\w{16,}/] } })`.
- Long texts are truncated so that a line stays below 16 000 bytes: the stack first, `msg` last.
- `log.child({ component: 'billing' })` adds attributes to every line; `memoryLog()` is the `Log`
  for tests.
- `createLog({ …, output: streamOutput(process.stdout) })` sends the lines elsewhere, the crash
  line too, and the wait before the process ends follows them; a service that tsx runs needs it,
  for esbuild's process shares stderr and makes it blocking. An output of its own,
  `(line, level, written) => …`, gets each line with its level and calls `written` once the line is
  out. `exitWhenWritten(log, code)` ends a process once its lines are out, or after 3 s.
- A line the logger cannot build does not throw: it becomes one at level `error` that says why.
- An output whose reader is gone ends the process, as Node does for any stream: its supervisor
  starts it again with a fresh output. A process that carried on would run without its lines from
  then on, its crash line included, and nothing would say so.
