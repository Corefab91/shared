import { lineOf, type ServiceResource } from './line.ts';
import { maskingFor, type Redaction } from './redaction.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * `msg` is the fixed name of the event; IDs and values stand in attributes, under OpenTelemetry's
 * name where its semantic conventions have one (`http.request.method`, `url.path`). `error` takes
 * what was thrown and becomes `exception.type`, `exception.message` and `exception.stacktrace`; the
 * message joins those of its causes.
 */
export interface LogAttributes {
	readonly error?: unknown;
	readonly [name: string]: unknown;
}

export type LogMethod = (eventName: string, attributes?: LogAttributes) => void;

export interface Log {
	readonly debug: LogMethod;
	readonly info: LogMethod;
	readonly warn: LogMethod;
	readonly error: LogMethod;
	/** A log whose every line also carries these attributes; the call's own win over them. */
	readonly child: (attributes: LogAttributes) => Log;
	/** Calls `flushed` once every line written before it has left the process. */
	readonly flush: (flushed: () => void) => void;
}

/**
 * Where the lines go. It calls `written` once the line has left the process, or throws where it
 * cannot write it; the level is for an output that files a line by it, as the systemd journal does.
 */
export type LogOutput = (line: string, level: LogLevel, written: () => void) => void;

/**
 * A Node stream as the output, such as `process.stdout`. A stream whose reader is gone ends the
 * process, as Node does for any stream, and its supervisor starts it again with a fresh output: a
 * process that carried on would run without its lines from then on, its crash line included, and
 * nothing would say so.
 */
export const streamOutput =
	(stream: { readonly write: (chunk: string, written: () => void) => unknown }): LogOutput =>
	(line, _level, written) => {
		stream.write(line, written);
	};

export interface LogOptions extends ServiceResource {
	readonly redact?: Redaction;
	/**
	 * stderr by default: stdout stays for a command's output. Under tsx, esbuild's process shares
	 * stderr and makes it blocking (tsx 4.23, Node 24), and a service it runs writes to stdout.
	 */
	readonly output?: LogOutput;
}

/** A line that cannot be built becomes a line that says why; one its output throws on goes to stderr. */
export function createLog({
	name,
	version,
	redact,
	output = streamOutput(process.stderr)
}: LogOptions): Log {
	const resource = { name, version };
	const masking = maskingFor(redact);
	let linesWritten = 0;
	let linesOut = 0;
	let waiting: { readonly linesBefore: number; readonly flushed: () => void }[] = [];
	const lineOut = (): void => {
		linesOut += 1;
		const due = waiting.filter(({ linesBefore }) => linesBefore <= linesOut);
		waiting = waiting.filter(({ linesBefore }) => linesBefore > linesOut);
		for (const { flushed } of due) flushed();
	};
	const flush = (flushed: () => void): void => {
		if (linesOut >= linesWritten) flushed();
		else waiting.push({ linesBefore: linesWritten, flushed });
	};
	const emit = (
		level: LogLevel,
		eventName: string,
		bound: readonly LogAttributes[],
		attributes: LogAttributes = {}
	): void => {
		const line = `${lineOf(resource, masking, level, eventName, [...bound, attributes])}\n`;
		linesWritten += 1;
		try {
			output(line, level, lineOut);
		} catch {
			try {
				process.stderr.write(line, lineOut);
			} catch {
				// Nowhere is left to write to.
				lineOut();
			}
		}
	};
	const logWith = (bound: readonly LogAttributes[]): Log => {
		const at =
			(level: LogLevel): LogMethod =>
			(eventName, attributes) => {
				emit(level, eventName, bound, attributes);
			};
		return {
			debug: at('debug'),
			info: at('info'),
			warn: at('warn'),
			error: at('error'),
			child: (attributes) => logWith([...bound, attributes]),
			flush
		};
	};
	return logWith([]);
}

export interface LoggedLine {
	readonly level: LogLevel;
	readonly eventName: string;
	readonly attributes: LogAttributes;
}

/** A Log for tests: it keeps each call as it came, its child's attributes merged in. */
export function memoryLog(): Log & { readonly lines: LoggedLine[] } {
	const lines: LoggedLine[] = [];
	const logWith = (bound: LogAttributes): Log => {
		const at =
			(level: LogLevel): LogMethod =>
			(eventName, attributes = {}) => {
				lines.push({ level, eventName, attributes: { ...bound, ...attributes } });
			};
		return {
			debug: at('debug'),
			info: at('info'),
			warn: at('warn'),
			error: at('error'),
			child: (attributes) => logWith({ ...bound, ...attributes }),
			flush: (flushed) => {
				flushed();
			}
		};
	};
	return { ...logWith({}), lines };
}
