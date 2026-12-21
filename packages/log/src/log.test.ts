import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createLog,
	currentTraceId,
	exceptionAttributes,
	inProcessTrace,
	inTrace,
	isTraceId,
	LOG_LINE_MAX_BYTES,
	memoryLog,
	newTraceId,
	serviceVersionFrom,
	streamOutput,
	type Log,
	type LogOutput
} from './index.ts';

const COMMIT = '0123456789abcdef0123456789abcdef01234567';

let writtenLines: string[] = [];
let log: Log;
beforeEach(() => {
	writtenLines = [];
	log = createLog({
		name: 'probe',
		version: COMMIT,
		output: (writtenLine, _level, written) => {
			writtenLines.push(writtenLine);
			written();
		}
	});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const parsedLines = (): Record<string, unknown>[] =>
	writtenLines.map((line) => {
		expect(line.endsWith('\n') && !line.slice(0, -1).includes('\n'), 'one line per event').toBe(
			true
		);
		return JSON.parse(line) as Record<string, unknown>;
	});

describe('a line', () => {
	it('writes each event as one line of JSON with time, level, event name, service, version and trace_id, in this order', () => {
		vi.useFakeTimers({ now: new Date('2026-11-24T02:46:09.240Z') });
		log.info('Session filed');
		log.warn('File missing', { 'file.path': 'a/b.br' });
		const [info, warn] = parsedLines();
		expect(info).toEqual({
			time: '2026-11-24T02:46:09.240Z',
			level: 'info',
			msg: 'Session filed',
			'service.name': 'probe',
			'service.version': COMMIT,
			trace_id: expect.stringMatching(/^[0-9a-f]{32}$/)
		});
		expect(Object.keys(info ?? {})).toEqual([
			'time',
			'level',
			'msg',
			'service.name',
			'service.version',
			'trace_id'
		]);
		expect(warn).toMatchObject({ level: 'warn', msg: 'File missing', 'file.path': 'a/b.br' });
	});

	it('carries each level as its name', () => {
		log.debug('d');
		log.info('i');
		log.warn('w');
		log.error('e');
		expect(parsedLines().map((line) => line.level)).toEqual(['debug', 'info', 'warn', 'error']);
	});

	it('lets no attribute of the caller overwrite what every line carries', () => {
		log.info('Real', { level: 'error', msg: 'Wrong', 'service.name': 'foreign', trace_id: 'x' });
		expect(parsedLines()[0]).toMatchObject({ level: 'info', msg: 'Real', 'service.name': 'probe' });
		expect(parsedLines()[0]?.trace_id).toMatch(/^[0-9a-f]{32}$/);
	});

	it('writes an object as JSON text, a Date as ISO time, a BigInt as its digits, and keeps numbers, booleans and null', () => {
		log.info('Values', {
			count: 3,
			done: false,
			none: null,
			at: new Date('2026-12-18T08:31:00.000Z'),
			never: new Date('not a date'),
			big: 10n,
			nested: { a: [1, 'two'] }
		});
		expect(parsedLines()[0]).toMatchObject({
			count: 3,
			done: false,
			none: null,
			at: '2026-12-18T08:31:00.000Z',
			never: 'Invalid Date',
			big: '10',
			nested: '{"a":[1,"two"]}'
		});
	});

	it('follows an object only down to the fourth level, also one that contains itself', () => {
		const circular: Record<string, unknown> = { name: 'a' };
		circular.self = circular;
		log.info('With a circular reference', { circular });
		expect(parsedLines()[0]?.circular).toBe(
			'{"name":"a","self":{"name":"a","self":{"name":"a","self":{"name":"a","self":"…"}}}}'
		);
	});

	it('writes a value as its toJSON says, as JSON.stringify does, with its credentials masked', () => {
		const url = new URL('https://user:strictly-secret@api.example.org/x?q=1');
		const selfish = { toJSON: (): unknown => selfish };
		log.info('Fetching', { url, request: { url }, selfish });
		expect(parsedLines()[0]).toMatchObject({
			url: 'https://user:[redacted]@api.example.org/x?q=1',
			request: '{"url":"https://user:[redacted]@api.example.org/x?q=1"}',
			selfish: '…'
		});
	});

	it('keeps attributes named as what every object inherits', () => {
		log.info('Loaded', { constructor: 'Foo', toString: 'x', valueOf: 1, hasOwnProperty: 2 });
		expect(parsedLines()[0]).toMatchObject({
			constructor: 'Foo',
			toString: 'x',
			valueOf: 1,
			hasOwnProperty: 2
		});
	});

	it('writes to stderr without an output of its own', () => {
		const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
		createLog({ name: 'probe', version: COMMIT }).info('To stderr');
		expect(stderr).toHaveBeenCalledOnce();
		expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toMatchObject({ msg: 'To stderr' });
	});

	it('writes to the output it names, and only there', () => {
		const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
		const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
		createLog({ name: 'probe', version: COMMIT, output: streamOutput(process.stdout) }).info(
			'To stdout'
		);
		expect(stderr).not.toHaveBeenCalled();
		expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({ msg: 'To stdout' });
	});

	it('gives the output each line’s level, for an output that files a line by it', () => {
		const levels: string[] = [];
		const filing = createLog({
			name: 'probe',
			version: COMMIT,
			output: (_line, level, written) => {
				levels.push(level);
				written();
			}
		});
		filing.debug('a');
		filing.child({ component: 'push' }).warn('b');
		filing.error('c');
		expect(levels).toEqual(['debug', 'warn', 'error']);
	});
});

describe('flush', () => {
	it('calls back once every line, its children’s too, has left the output', () => {
		const unwritten: (() => void)[] = [];
		const held = createLog({
			name: 'probe',
			version: COMMIT,
			output: (_line, _level, written) => unwritten.push(written)
		});
		held.info('First');
		held.child({ component: 'push' }).info('Second');
		let flushed = 0;
		held.flush(() => (flushed += 1));
		unwritten.shift()?.();
		expect(flushed).toBe(0);
		unwritten.shift()?.();
		expect(flushed).toBe(1);
	});

	it('does not wait for the lines written after it', () => {
		const unwritten: (() => void)[] = [];
		const busy = createLog({
			name: 'probe',
			version: COMMIT,
			output: (_line, _level, written) => unwritten.push(written)
		});
		busy.error('Crash');
		let flushed = false;
		busy.flush(() => (flushed = true));
		busy.info('Still busy');
		unwritten.shift()?.();
		expect(flushed).toBe(true);
		expect(unwritten).toHaveLength(1);
	});

	it('calls back at once where nothing waits', () => {
		let flushed = false;
		log.info('Out at once');
		log.flush(() => (flushed = true));
		expect(flushed).toBe(true);
	});
});

describe('a child', () => {
	it('carries its attributes into every line, under the call’s own, and passes them on to its child', () => {
		const component = log.child({ component: 'billing', step: 'first' });
		component.info('Started', { step: 'second' });
		component.child({ team: 't1' }).warn('Late');
		const [started, late] = parsedLines();
		expect(started).toMatchObject({ msg: 'Started', component: 'billing', step: 'second' });
		expect(late).toMatchObject({ msg: 'Late', component: 'billing', step: 'first', team: 't1' });
	});
});

describe('an error', () => {
	it('becomes exception.type, exception.message and exception.stacktrace with the chain over cause, its code error.type', () => {
		const rootCause = Object.assign(new Error('connect ENOENT /run/postgresql/.s.PGSQL.5432'), {
			code: 'ENOENT'
		});
		log.error('Health check of the database failed', { error: rootCause });
		log.error('Turn failed', { error: new TypeError('turn', { cause: rootCause }) });
		const [withCode, withCause] = parsedLines();
		expect(withCode).toMatchObject({
			msg: 'Health check of the database failed',
			'exception.type': 'Error',
			'exception.message': 'connect ENOENT /run/postgresql/.s.PGSQL.5432',
			'error.type': 'ENOENT'
		});
		expect(withCode).not.toHaveProperty('error');
		expect(withCause).toMatchObject({
			'exception.type': 'TypeError',
			'exception.message': 'turn: connect ENOENT /run/postgresql/.s.PGSQL.5432'
		});
		expect(withCause).not.toHaveProperty('error.type');
		expect(withCause?.['exception.stacktrace']).toMatch(
			/^TypeError: turn\n {4}at .*\n\[cause\] Error: connect ENOENT \/run\/postgresql\/\.s\.PGSQL\.5432\n {4}at /s
		);
	});

	it('names the errors of an AggregateError in the message and the stack, for they are its causes', () => {
		const refused = new AggregateError(
			[new Error('connect ECONNREFUSED ::1'), new Error('connect ECONNREFUSED 127.0.0.1')],
			''
		);
		log.error('Connecting failed', { error: refused });
		log.error('Export failed', { error: new TypeError('fetch failed', { cause: refused }) });
		log.error('Import failed', { error: new AggregateError([new Error('a'), 'b'], 'Two failed') });
		const [connecting, fetching, importing] = parsedLines();
		expect(connecting?.['exception.message']).toBe(
			'connect ECONNREFUSED ::1; connect ECONNREFUSED 127.0.0.1'
		);
		expect(fetching?.['exception.message']).toBe(
			'fetch failed: connect ECONNREFUSED ::1; connect ECONNREFUSED 127.0.0.1'
		);
		expect(importing?.['exception.message']).toBe('Two failed: a; b');
		const stack = String(connecting?.['exception.stacktrace']);
		expect(stack).toContain('[errors] Error: connect ECONNREFUSED ::1');
		expect(stack).toContain('[errors] Error: connect ECONNREFUSED 127.0.0.1');
	});

	it('follows causes only down to the fourth level, also a chain that returns to itself', () => {
		const looping = new Error('again');
		looping.cause = looping;
		log.error('Looping', { error: looping });
		log.error('Silent', { error: new Error('', { cause: new Error('the reason') }) });
		const [loop, silent] = parsedLines();
		expect(loop?.['exception.message']).toBe('again: again: again: again: again');
		expect(silent?.['exception.message']).toBe('the reason');
	});

	it('writes a cause or an aggregated entry that holds the error again, and an error as an attribute as its type and own message', () => {
		const job: { error?: Error } = {};
		job.error = new Error('Job failed', { cause: job });
		const batch: unknown[] = [];
		const failedBatch = new AggregateError([batch], 'Batch failed');
		batch.push(failedBatch);
		log.error('Job failed', { error: job.error });
		log.error('Batch failed', { error: failedBatch });
		log.warn('Retrying', { job });
		const [jobLine, batchLine, retrying] = parsedLines();
		expect(jobLine).toMatchObject({
			msg: 'Job failed',
			'exception.message': 'Job failed: {"error":"Error: Job failed"}'
		});
		expect(jobLine?.['exception.stacktrace']).toContain('[cause] {"error":"Error: Job failed"}');
		expect(batchLine).toMatchObject({
			msg: 'Batch failed',
			'exception.message': 'Batch failed: ["AggregateError: Batch failed"]'
		});
		expect(retrying).toMatchObject({ job: '{"error":"Error: Job failed"}' });
	});

	it('names the type by the class where the name says nothing, and by the name otherwise', () => {
		class DatabaseError extends Error {
			override name = 'error';
		}
		class DrizzleQueryError extends Error {}
		log.error('a', { error: new DatabaseError('duplicate key value') });
		log.error('b', { error: new DrizzleQueryError('x') });
		log.error('c', { error: new DOMException('This operation was aborted', 'AbortError') });
		expect(parsedLines().map((line) => line['exception.type'])).toEqual([
			'DatabaseError',
			'DrizzleQueryError',
			'AbortError'
		]);
	});

	it('writes no other property of an error, for in them travels what does not belong in the log', () => {
		const error = Object.assign(new Error('The tracker refuses'), {
			token: 'api_secret',
			detail: 'Key (title)=(My diary) already exists.'
		});
		log.error('Ticket failed', { error: new Error('turn', { cause: error }) });
		expect(writtenLines.join('')).not.toMatch(/api_secret|diary/);
		expect(parsedLines()[0]?.['exception.stacktrace']).toContain(
			'[cause] Error: The tracker refuses'
		);
	});

	it('writes a thrown value that is no Error with its content', () => {
		log.error('Thrown value is no Error', { error: 'only text' });
		log.error('Thrown value is no Error', { error: { reason: 'broken', tries: 3 } });
		const [text, object] = parsedLines();
		expect(text).toMatchObject({ 'exception.type': 'string', 'exception.message': 'only text' });
		expect(text).not.toHaveProperty('exception.stacktrace');
		expect(object).toMatchObject({
			'exception.type': 'object',
			'exception.message': '{"reason":"broken","tries":3}'
		});
	});

	it('gives its attributes on their own, for a report that is no line', () => {
		expect(exceptionAttributes(Object.assign(new Error('gone'), { code: 'ENOENT' }))).toEqual({
			'exception.type': 'Error',
			'exception.message': 'gone',
			'exception.stacktrace': expect.stringMatching(/^Error: gone\n {4}at /),
			'error.type': 'ENOENT'
		});
	});
});

describe('the trace', () => {
	it('gives every request or job a new trace_id that holds across an await; outside of them that of the process applies', async () => {
		log.info('Start');
		await inTrace(async () => {
			log.info('Job begins', { 'job.id': 1 });
			await new Promise((resolve) => setTimeout(resolve, 1));
			log.info('Job ends', { 'job.id': 1 });
		});
		inTrace(() => {
			log.info('Job runs', { 'job.id': 2 });
		});
		log.info('End');
		const [start, begins, ends, two, end] = parsedLines().map((line) => line.trace_id);
		expect(begins).toBe(ends);
		expect(new Set([start, begins, two]).size).toBe(3);
		expect(end).toBe(start);
	});

	it('returns into a job with its trace_id, and inProcessTrace writes with that of the process', () => {
		const processTraceId = currentTraceId();
		const id = inTrace(() => currentTraceId());
		inTrace(() => {
			log.info('Back in the job');
			inProcessTrace(() => {
				log.info('Belongs to the process');
			});
		}, id);
		expect(parsedLines().map((line) => line.trace_id)).toEqual([id, processTraceId]);
		expect(id).not.toBe(processTraceId);
	});

	it('takes an id from outside only as a W3C trace id', () => {
		expect(isTraceId(newTraceId())).toBe(true);
		for (const id of [
			'0af7651916cd43dd8448eb211c80319c'.toUpperCase(),
			'0'.repeat(32),
			'a'.repeat(31),
			'dev_ABC-123',
			'00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'
		])
			expect(isTraceId(id), id).toBe(false);
	});
});

describe('the limit of a line', () => {
	it('truncates a stack trace over 16 KB until the line with its line break fits', () => {
		const error = new Error('too deep');
		const stackFrames = Array.from(
			{ length: 2000 },
			(_, i) => `    at f${String(i)} (file:///x.js:1:1)`
		);
		error.stack = `Error: too deep\n${stackFrames.join('\n')}`;
		log.error('Pass failed', { error, session: 'ä'.repeat(100) });
		const [writtenLine] = writtenLines;
		expect(Buffer.byteLength(writtenLine ?? '')).toBeLessThanOrEqual(LOG_LINE_MAX_BYTES);
		expect(Buffer.byteLength(writtenLine ?? '')).toBeGreaterThan(LOG_LINE_MAX_BYTES - 100);
		const line = parsedLines()[0];
		expect(line).toMatchObject({
			msg: 'Pass failed',
			session: 'ä'.repeat(100),
			'exception.message': 'too deep'
		});
		expect(line?.['exception.stacktrace']).toMatch(/^Error: …\n {4}at f0 .*…$/s);
	});

	it('truncates the error message itself where it alone is over 16 KB, and leaves the stack frames whole', () => {
		const longMessage = 'x'.repeat(20_000);
		const error = new Error(longMessage);
		const stackFrames = Array.from(
			{ length: 3 },
			(_, i) => `    at f${String(i)} (file:///x.js:1:1)`
		);
		error.stack = `Error: ${longMessage}\n${stackFrames.join('\n')}`;
		log.error('Fetch failed', { error });
		expect(Buffer.byteLength(writtenLines[0] ?? '')).toBeLessThanOrEqual(LOG_LINE_MAX_BYTES);
		const line = parsedLines()[0];
		expect(line?.['exception.stacktrace']).toBe(`Error: …\n${stackFrames.join('\n')}`);
		expect(line?.['exception.message']).toMatch(/^x+…$/);
	});

	it('with a long error message, truncates first its repetition in the stack header, so that stack frames stay', () => {
		const longMessage = `Upstream: ${'"x"'.repeat(1500)}`;
		const error = new Error(longMessage);
		const stackFrames = Array.from(
			{ length: 100 },
			(_, i) => `    at f${String(i)} (file:///x.js:1:1)`
		);
		error.stack = `Error: ${longMessage}\n${stackFrames.join('\n')}`;
		log.error('Fetch failed', { error });
		expect(Buffer.byteLength(writtenLines[0] ?? '')).toBeLessThanOrEqual(LOG_LINE_MAX_BYTES);
		const line = parsedLines()[0];
		expect(line?.['exception.message']).toBe(longMessage);
		expect(line?.['exception.stacktrace']).toMatch(
			/^Error: Upstream: "x".*…\n {4}at f0 .*\n {4}at f99 \(file:\/\/\/x\.js:1:1\)$/s
		);
	});

	it('truncates a line over 16 KB at a large attribute, also one that is an object, and at msg last', () => {
		log.warn('Reason from the API', { reason: '"x"'.repeat(8000) });
		log.info('Large', { terms: Array.from({ length: 3000 }, (_, i) => `term ${String(i)}`) });
		log.info('y'.repeat(20_000));
		for (const writtenLine of writtenLines)
			expect(Buffer.byteLength(writtenLine)).toBeLessThanOrEqual(LOG_LINE_MAX_BYTES);
		const [reason, large, longEventName] = parsedLines();
		expect(reason).toMatchObject({
			msg: 'Reason from the API',
			reason: expect.stringMatching(/^"x".*…$/)
		});
		expect(large).toMatchObject({
			msg: 'Large',
			terms: expect.stringMatching(/^\["term 0",.*…$/)
		});
		expect(longEventName?.msg).toMatch(/^y+…$/);
	});

	it('never cuts inside a character, also not one JavaScript holds as two code units', () => {
		for (let shift = 0; shift < 8; shift++) {
			writtenLines = [];
			log.info('Emoji', { text: `${'x'.repeat(shift)}${'😀ä𝄞"'.repeat(3_000)}` });
			const text = String(parsedLines()[0]?.text);
			expect(Buffer.byteLength(writtenLines[0] ?? '')).toBeLessThanOrEqual(LOG_LINE_MAX_BYTES);
			expect(text.endsWith('…')).toBe(true);
			expect(text.isWellFormed(), `shift ${String(shift)}`).toBe(true);
		}
	});

	it('serialises four times the attributes with about four times the work, not the sixteen times of its square', () => {
		const serializations = vi.spyOn(JSON, 'stringify');
		const serializedCharactersFor = (attributeCount: number, length: number): number => {
			serializations.mockClear();
			log.info(
				'Many',
				Object.fromEntries(
					Array.from({ length: attributeCount }, (_, i) => [
						`attribute${String(i)}`,
						'x'.repeat(length)
					])
				)
			);
			return serializations.mock.results.reduce(
				(characters, { value }) => characters + (value as string).length,
				0
			);
		};
		for (const [attributeCount, length] of [
			[100, 1000],
			[1000, 12]
		] as const) {
			const growth =
				serializedCharactersFor(4 * attributeCount, length) /
				serializedCharactersFor(attributeCount, length);
			expect(growth, `${String(attributeCount)} attributes of ${String(length)}`).toBeLessThan(8);
		}
	});
});

describe('never throwing', () => {
	it('writes a line that cannot be built as one at level error that says why, with the event name', () => {
		const broken = {
			get value(): string {
				throw new Error('not readable');
			}
		};
		expect(() => {
			log.info('With a getter', { broken });
		}).not.toThrow();
		expect(parsedLines()[0]).toMatchObject({
			level: 'error',
			msg: 'Log line could not be written: With a getter',
			'service.name': 'probe',
			'exception.message': 'not readable'
		});
	});

	it('also when what the attribute threw cannot be read either', () => {
		const unreadable = new Proxy(
			{},
			{
				ownKeys() {
					throw new Error('a trap');
				}
			}
		);
		const broken = {
			get value(): string {
				// eslint-disable-next-line @typescript-eslint/only-throw-error -- the case under test
				throw unreadable;
			}
		};
		expect(() => {
			log.info('With a proxy', { broken });
		}).not.toThrow();
		expect(parsedLines()[0]).toEqual({
			time: expect.any(String),
			level: 'error',
			msg: 'Log line could not be written',
			'service.name': 'probe',
			'service.version': COMMIT,
			trace_id: expect.stringMatching(/^[0-9a-f]{32}$/)
		});
	});

	it('writes to stderr where its output throws, and waits for the line there', () => {
		const unwritten: (() => void)[] = [];
		const stderr = vi
			.spyOn(process.stderr, 'write')
			.mockImplementation((_line: string | Uint8Array, written?: unknown) => {
				if (typeof written === 'function') unwritten.push(written as () => void);
				return true;
			});
		const gone: LogOutput = () => {
			throw new Error('output gone');
		};
		const failing = createLog({ name: 'probe', version: COMMIT, output: gone });
		failing.warn('Still written');
		expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toMatchObject({ msg: 'Still written' });
		let flushed = false;
		failing.flush(() => (flushed = true));
		expect(flushed).toBe(false);
		unwritten.shift()?.();
		expect(flushed).toBe(true);
	});
});

describe('memoryLog', () => {
	it('keeps each call as it came, with the attributes of its child', () => {
		const memory = memoryLog();
		const error = new Error('x');
		memory.info('Plain');
		memory.child({ component: 'push' }).error('Failed', { error });
		expect(memory.lines).toEqual([
			{ level: 'info', eventName: 'Plain', attributes: {} },
			{ level: 'error', eventName: 'Failed', attributes: { component: 'push', error } }
		]);
		let flushed = false;
		memory.flush(() => (flushed = true));
		expect(flushed).toBe(true);
	});
});

describe('serviceVersionFrom', () => {
	it('reads service.version from OTEL_RESOURCE_ATTRIBUTES', () => {
		expect(serviceVersionFrom(`service.version=${COMMIT}`)).toBe(COMMIT);
		expect(
			serviceVersionFrom(`deployment.environment=prod, service.version = ${COMMIT} ,x=y`)
		).toBe(COMMIT);
		expect(serviceVersionFrom('service.version=v1%2C2')).toBe('v1,2');
	});

	it('calls the version unknown where no release set it', () => {
		expect(serviceVersionFrom(undefined)).toBe('unknown');
		expect(serviceVersionFrom('')).toBe('unknown');
		expect(serviceVersionFrom('service.version=')).toBe('unknown');
		expect(serviceVersionFrom('service.name=app')).toBe('unknown');
	});
});
