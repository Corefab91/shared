import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';

const PACKAGE = JSON.stringify(new URL('./index.ts', import.meta.url).href);

const SET_UP = `import { createLog, exitWhenWritten, logProcess } from ${PACKAGE};
const log = createLog({ name: 'probe', version: 'v' });`;

const linesOf = (output: string): Record<string, unknown>[] =>
	output
		.trimEnd()
		.split('\n')
		.map((line) => JSON.parse(line) as Record<string, unknown>);

// A process of its own: what logProcess sets holds for the whole process, and an uncaught throw ends
// it. Waiting for the crash line takes up to 3 s, beyond vitest's default timeout on a busy machine.
describe('logProcess', { timeout: 15_000 }, () => {
	it('turns the console, a warning from Node and a throw that nobody catches into lines, and ends with 1', () => {
		const spawned = spawnSync(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`${SET_UP}
				 logProcess(log, { console: true });
				 console.log('Listening on http://0.0.0.0:%d', 3000);
				 console.log('a %s b %s', undefined, 'x');
				 console.error(new Error('without text'));
				 process.emitWarning('deprecated', 'DeprecationWarning');
				 await new Promise((resolve) => setTimeout(resolve, 10));
				 throw new Error('These environment variables are missing or empty: DATABASE_URL');`
			],
			{ encoding: 'utf8' }
		);
		expect(spawned.status).toBe(1);
		expect(spawned.stdout).toBe('');
		const lines = linesOf(spawned.stderr);
		expect(lines.map((line) => [line.level, line.msg])).toEqual([
			['info', 'Listening on http://0.0.0.0:3000'],
			['info', 'a undefined b x'],
			['error', 'console.error'],
			['warn', 'Warning from Node'],
			['error', 'The process ends on an uncaught exception']
		]);
		for (const line of lines) expect(line).toMatchObject({ 'service.name': 'probe' });
		expect(lines[2]).toMatchObject({ 'exception.message': 'without text' });
		expect(lines[3]).toMatchObject({
			'exception.type': 'DeprecationWarning',
			'exception.message': 'deprecated'
		});
		expect(lines[4]).toMatchObject({
			'exception.message': 'These environment variables are missing or empty: DATABASE_URL',
			origin: 'unhandledRejection'
		});
	});

	it('leaves the console alone without the option', () => {
		const spawned = spawnSync(
			process.execPath,
			['--input-type=module', '-e', `${SET_UP}\nlogProcess(log);\nconsole.log('plain');`],
			{ encoding: 'utf8' }
		);
		expect(spawned.status).toBe(0);
		expect(spawned.stdout).toBe('plain\n');
		expect(spawned.stderr).toBe('');
	});

	const OUTPUTS = [
		{ output: 'streamOutput(process.stderr)', pipe: 'stderr' },
		{ output: 'streamOutput(process.stdout)', pipe: 'stdout' },
		{ output: "() => { throw new Error('Output gone'); }", pipe: 'stderr' }
	] as const;

	for (const { output, pipe } of OUTPUTS)
		describe(`with ${output} as its output`, () => {
			function crashAfterFilling() {
				return spawn(
					process.execPath,
					[
						'--input-type=module',
						'-e',
						`import { createLog, logProcess, streamOutput } from ${PACKAGE};
						 const log = createLog({ name: 'probe', version: 'v', output: ${output} });
						 logProcess(log);
						 for (let i = 0; i < 300; i++) log.info('Filler', { padding: 'x'.repeat(1000) });
						 setTimeout(() => { throw new Error('boom'); });`
					],
					{ stdio: ['ignore', 'pipe', 'pipe'] }
				);
			}

			it('ends only once the crash line has left a full pipe whose reader starts after 2 s', async () => {
				const child = crashAfterFilling();
				const closed = once(child, 'close');
				child[pipe].pause();
				await delay(2000);
				let written = '';
				child[pipe].setEncoding('utf8').on('data', (chunk: string) => (written += chunk));
				child[pipe].resume();
				const [exitCode] = await closed;
				expect(exitCode).toBe(1);
				const lines = linesOf(written);
				expect(lines).toHaveLength(301);
				expect(lines.at(-1)).toMatchObject({ level: 'error', 'exception.message': 'boom' });
			});

			it('still ends with 1 when nobody reads the full pipe', async () => {
				const child = crashAfterFilling();
				const closed = once(child, 'close');
				child[pipe].pause();
				const [exitCode] = await closed;
				expect(exitCode).toBe(1);
			});
		});
});

describe('exitWhenWritten', () => {
	it('ends a process that a server would keep alive, with its code, once what was written is out', () => {
		const spawned = spawnSync(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`${SET_UP}\nsetInterval(() => {}, 1000);\nlog.info('Shut down');\nexitWhenWritten(log, 3);`
			],
			{ encoding: 'utf8', timeout: 10_000 }
		);
		expect(spawned.status).toBe(3);
		expect(linesOf(spawned.stderr)).toMatchObject([{ msg: 'Shut down' }]);
	});

	it('does not wait for the lines a crashed process goes on writing', () => {
		const spawned = spawnSync(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`import { writeSync } from 'node:fs';
				 import { createLog, logProcess } from ${PACKAGE};
				 const unwritten = [];
				 const log = createLog({
					 name: 'probe',
					 version: 'v',
					 output: (line, _level, written) => unwritten.push({ line, written })
				 });
				 logProcess(log);
				 let crashedAt;
				 process.on('uncaughtException', () => {
					 crashedAt = performance.now();
					 log.info('Still busy');
					 const crash = unwritten.shift();
					 writeSync(1, crash.line);
					 crash.written();
				 });
				 process.on('exit', () => writeSync(1, JSON.stringify({ waited: performance.now() - crashedAt }) + '\\n'));
				 setInterval(() => {}, 1000);
				 setTimeout(() => { throw new Error('boom'); });`
			],
			{ encoding: 'utf8', timeout: 10_000 }
		);
		expect(spawned.status).toBe(1);
		const [crash, waited] = linesOf(spawned.stdout);
		expect(crash).toMatchObject({ msg: 'The process ends on an uncaught exception' });
		expect(waited?.waited).toBeLessThan(1000);
	});
});
