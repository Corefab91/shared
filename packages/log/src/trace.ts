import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

const TRACE_ID = /^(?!0{32}$)[0-9a-f]{32}$/;

const traces = new AsyncLocalStorage<string | undefined>();

/** A W3C Trace Context trace id, so that tracing with spans can take the ids over unchanged. */
export const newTraceId = (): string => randomBytes(16).toString('hex');

/** For an id from outside, such as a header: 32 lower-case hex digits, not all zero. */
export const isTraceId = (value: string): boolean => TRACE_ID.test(value);

const processTraceId = newTraceId();

/** What `callback` logs, after an await too, carries this trace id: a request or a job is one trace. */
export function inTrace<T>(callback: () => T, id: string = newTraceId()): T {
	return traces.run(id, callback);
}

/** A line outside any trace belongs to the process, which keeps one trace id for its life. */
export function currentTraceId(): string {
	return traces.getStore() ?? processTraceId;
}

/** An event on a connection that a request once opened does not belong to that request. */
export function inProcessTrace<T>(callback: () => T): T {
	return traces.run(undefined, callback);
}
