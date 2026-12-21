import { format } from 'node:util';
import type { Log, LogLevel } from './log.ts';

/**
 * A crash line waited 1 s and was lost behind a slow reader where 3 s kept it (a reader starting
 * after 2 s, more than 64 KiB queued; Node 24, Linux). It also ends a process whose pipe nobody reads.
 */
const WRITTEN_DEADLINE_MS = 3_000;

/**
 * Ends the process once every line of `log` has left it, or after WRITTEN_DEADLINE_MS: on a pipe
 * Node writes asynchronously under Linux, and exit discards what still waits.
 */
export function exitWhenWritten(log: Log, code: number): void {
	process.exitCode = code;
	log.flush(() => process.exit(code));
	setTimeout(() => process.exit(code), WRITTEN_DEADLINE_MS).unref();
}

const CONSOLE_LEVELS = [
	['debug', 'debug'],
	['log', 'info'],
	['info', 'info'],
	['warn', 'warn'],
	['error', 'error']
] as const satisfies ReadonlyArray<readonly [keyof Console, LogLevel]>;

function redirectConsole(log: Log): void {
	for (const [methodName, level] of CONSOLE_LEVELS)
		console[methodName] = (...args: unknown[]) => {
			const errorIndex = args.findIndex((arg) => arg instanceof Error);
			const error = errorIndex === -1 ? undefined : args[errorIndex];
			const text = format(...args.filter((_arg, index) => index !== errorIndex));
			log[level](text === '' ? `console.${methodName}` : text, { error });
		};
}

/**
 * An exception nobody catches and Node's warnings become lines of `log`; the exception then ends the
 * process with 1, as without a listener. With `console`, what other packages write to the console
 * becomes lines too. The earlier it runs, the more it catches: before the other modules load.
 */
export function logProcess(
	log: Log,
	{ console: withConsole = false }: { readonly console?: boolean } = {}
): void {
	if (withConsole) redirectConsole(log);
	process.on('uncaughtException', (error, origin) => {
		log.error('The process ends on an uncaught exception', { error, origin });
		exitWhenWritten(log, 1);
	});
	// Node writes a warning through a listener of its own; without it only this one remains.
	process.removeAllListeners('warning');
	process.on('warning', (warning) => {
		log.warn('Warning from Node', { error: warning });
	});
}
