import type { LogAttributes, LogLevel } from './log.ts';
import { maskingFor, REDACTED, type Masking } from './redaction.ts';
import { currentTraceId } from './trace.ts';

export interface ServiceResource {
	readonly name: string;
	readonly version: string;
}

/**
 * Below the smallest splitter on the way into the systemd journal: dockerd's copier (16 KiB) for a
 * container with a log driver, and journald (LineMax, 48K). A split line is no longer JSON. A
 * longer line is cut to it: the stack first, `msg` last.
 */
export const LOG_LINE_MAX_BYTES = 16_000;

const ELLIPSIS = '…';

/** This deep a line follows an error's chain of causes or an object; one that contains itself ends there. */
const MAX_DEPTH = 4;

const NEVER_TRUNCATED = ['time', 'level', 'service.name', 'service.version', 'trace_id'];

type LineAttributes = Record<string, unknown>;

/** A name that starts in lower case does not count: pg calls every error of the server «error». */
function exceptionType(error: Error): string {
	return error.name !== 'Error' && /^[A-Z]/.test(error.name) ? error.name : error.constructor.name;
}

/** Node's and PostgreSQL's reason for an error, as they set it in `code`. */
const errorCode = (error: Error): string | undefined =>
	'code' in error && typeof error.code === 'string' && error.code !== '' ? error.code : undefined;

/** As JSON.stringify: a URL, a Buffer or a decimal says itself what it is in JSON. */
const hasToJSON = (value: object): value is { toJSON: () => unknown } =>
	'toJSON' in value && typeof value.toJSON === 'function';

function sanitized(value: unknown, remainingDepth: number, masking: Masking): unknown {
	if (typeof value === 'string') return masking.text(value);
	if (typeof value === 'bigint' || typeof value === 'symbol' || typeof value === 'function')
		return String(value);
	if (typeof value !== 'object' || value === null) return value;
	if (value instanceof Error) return masking.text(`${exceptionType(value)}: ${value.message}`);
	if (value instanceof Date)
		return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
	if (remainingDepth === 0) return ELLIPSIS;
	if (hasToJSON(value)) return sanitized(value.toJSON(), remainingDepth - 1, masking);
	if (Array.isArray(value))
		return value.map((nested: unknown) => sanitized(nested, remainingDepth - 1, masking));
	return Object.fromEntries(
		Object.entries(value).map(([name, nested]: [string, unknown]) => [
			name,
			masking.masks(name, nested) ? REDACTED : sanitized(nested, remainingDepth - 1, masking)
		])
	);
}

function sanitizedText(value: unknown, masking: Masking): string {
	const sanitizedValue = sanitized(value, MAX_DEPTH, masking);
	if (typeof sanitizedValue === 'string') return sanitizedValue;
	return sanitizedValue === undefined ? 'undefined' : JSON.stringify(sanitizedValue);
}

/** An object as text, so that it can be truncated and the number of field names stays small. */
function attributeValue(name: string, value: unknown, masking: Masking): unknown {
	if (masking.masks(name, value)) return REDACTED;
	const sanitizedValue = sanitized(value, MAX_DEPTH, masking);
	return typeof sanitizedValue === 'object' && sanitizedValue !== null
		? JSON.stringify(sanitizedValue)
		: sanitizedValue;
}

/**
 * The message followed by those of the errors it aggregates and of its cause, as Go joins a wrapped
 * error's: undici's `fetch failed` and Node's AggregateError from a connect to several addresses,
 * whose own message is empty, keep their reason there. Each message is masked before they are joined,
 * as in the stack.
 */
function reason(error: unknown, remainingDepth: number, masking: Masking): string {
	if (!(error instanceof Error)) return sanitizedText(error, masking);
	const ownMessage = masking.text(error.message);
	if (remainingDepth === 0) return ownMessage;
	const aggregatedErrors: unknown[] = error instanceof AggregateError ? error.errors : [];
	const aggregated = aggregatedErrors
		.map((aggregatedError) => reason(aggregatedError, remainingDepth - 1, masking))
		.join('; ');
	const cause = error.cause === undefined ? '' : reason(error.cause, remainingDepth - 1, masking);
	return [ownMessage, aggregated, cause].filter((part) => part !== '').join(': ');
}

/** Each error's own text is masked before the chain is joined, so that a rule running to the end of its text keeps the causes after it. */
function stack(error: unknown, remainingDepth: number, masking: Masking): string {
	if (!(error instanceof Error)) return sanitizedText(error, masking);
	const ownStack = masking.text(error.stack ?? `${exceptionType(error)}: ${error.message}`);
	if (remainingDepth === 0) return ownStack;
	const aggregatedErrors: unknown[] = error instanceof AggregateError ? error.errors : [];
	return [
		ownStack,
		...aggregatedErrors.map(
			(aggregatedError) => `[errors] ${stack(aggregatedError, remainingDepth - 1, masking)}`
		),
		...(error.cause === undefined
			? []
			: [`[cause] ${stack(error.cause, remainingDepth - 1, masking)}`])
	].join('\n');
}

/**
 * No other property of the error, for in them travels what does not belong in the log, a token or
 * PostgreSQL's `detail`.
 */
export function exceptionAttributes(
	error: unknown,
	masking: Masking = maskingFor()
): Record<string, string> {
	if (!(error instanceof Error))
		return { 'exception.type': typeof error, 'exception.message': sanitizedText(error, masking) };
	const code = errorCode(error);
	return {
		'exception.type': exceptionType(error),
		'exception.message': reason(error, MAX_DEPTH, masking),
		'exception.stacktrace': stack(error, MAX_DEPTH, masking),
		...(code === undefined ? {} : { 'error.type': code })
	};
}

const envelope = (resource: ServiceResource, level: LogLevel, msg: string): LineAttributes => ({
	time: new Date().toISOString(),
	level,
	msg,
	'service.name': resource.name,
	'service.version': resource.version,
	trace_id: currentTraceId()
});

function lineAttributes(
	resource: ServiceResource,
	masking: Masking,
	level: LogLevel,
	eventName: string,
	given: readonly LogAttributes[]
): LineAttributes {
	const { error, ...callerAttributes } = Object.assign({}, ...given) as LogAttributes;
	const lineEnvelope = envelope(resource, level, masking.text(eventName));
	const exception = error === undefined ? {} : exceptionAttributes(error, masking);
	const ownAttributes = Object.entries(callerAttributes)
		.filter(([name]) => !Object.hasOwn(lineEnvelope, name) && !Object.hasOwn(exception, name))
		.map(([name, value]): [string, unknown] => [name, attributeValue(name, value, masking)]);
	return { ...lineEnvelope, ...Object.fromEntries(ownAttributes), ...exception };
}

/** A line's bytes are the sum of its parts', so that a cut changes them by what its value changes. */
const serializedBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

interface Cut {
	attributeName: string;
	keptStart: string;
	truncatable: string;
	keptEnd: string;
}

type TruncationStep = (attributes: LineAttributes, lineBytes: number) => Cut[];

const textAttribute = (attributes: LineAttributes, name: string): string => {
	const value = attributes[name];
	return typeof value === 'string' ? value : '';
};

const wholeAttributeCut = (attributes: LineAttributes, attributeName: string): Cut => ({
	attributeName,
	keptStart: '',
	truncatable: textAttribute(attributes, attributeName),
	keptEnd: ''
});

const repeatedErrorMessageInStack: TruncationStep = (attributes) => {
	const stackTrace = textAttribute(attributes, 'exception.stacktrace');
	const firstStackFrameIndex = stackTrace.search(/\n\s+at /);
	if (firstStackFrameIndex === -1) return [];
	const stackHeader = stackTrace.slice(0, firstStackFrameIndex);
	const typeEnd = stackHeader.indexOf(': ');
	const messageStart = typeEnd === -1 ? 0 : typeEnd + 2;
	return [
		{
			attributeName: 'exception.stacktrace',
			keptStart: stackHeader.slice(0, messageStart),
			truncatable: stackHeader.slice(messageStart),
			keptEnd: stackTrace.slice(firstStackFrameIndex)
		}
	];
};

const errorMessage: TruncationStep = (attributes) => [
	wholeAttributeCut(attributes, 'exception.message')
];

const errorMessageIfEnough: TruncationStep = (attributes, lineBytes) => {
	const messageBytes = serializedBytes(textAttribute(attributes, 'exception.message'));
	const fitsWithoutMessage =
		lineBytes - messageBytes + serializedBytes(ELLIPSIS) <= LOG_LINE_MAX_BYTES;
	return fitsWithoutMessage ? errorMessage(attributes, lineBytes) : [];
};

const stackFromTheEnd: TruncationStep = (attributes) => [
	wholeAttributeCut(attributes, 'exception.stacktrace')
];

const ownAttributesLongestFirst: TruncationStep = (attributes) =>
	Object.keys(attributes)
		.filter(
			(name) => !NEVER_TRUNCATED.includes(name) && name !== 'msg' && !name.startsWith('exception.')
		)
		.map((name) => wholeAttributeCut(attributes, name))
		.sort((a, b) => b.truncatable.length - a.truncatable.length);

const eventNameLast: TruncationStep = (attributes) => [wholeAttributeCut(attributes, 'msg')];

const TRUNCATION_STEPS: TruncationStep[] = [
	repeatedErrorMessageInStack,
	errorMessageIfEnough,
	stackFromTheEnd,
	errorMessage,
	ownAttributesLongestFirst,
	eventNameLast
];

/**
 * A binary search finds how many code units stay, for in JSON one becomes one to six bytes. It never
 * stops inside a pair of surrogates: JSON escapes the lone half to six bytes, more than the whole
 * character takes. It serialises only the cut value, so that the work grows with the line and not
 * with its square.
 */
function applyCut(attributes: LineAttributes, cut: Cut, lineBytes: number): number {
	const truncatedTo = (characterCount: number): string =>
		`${cut.keptStart}${cut.truncatable.slice(0, characterCount)}${ELLIPSIS}${cut.keptEnd}`;
	const otherBytes = lineBytes - serializedBytes(attributes[cut.attributeName]);
	let keptCharacters = 0;
	for (let upperBound = cut.truncatable.length - 1; keptCharacters < upperBound;) {
		const middle = Math.ceil((keptCharacters + upperBound) / 2);
		if (otherBytes + serializedBytes(truncatedTo(middle)) <= LOG_LINE_MAX_BYTES)
			keptCharacters = middle;
		else upperBound = middle - 1;
	}
	attributes[cut.attributeName] = truncatedTo(keptCharacters);
	return otherBytes + serializedBytes(attributes[cut.attributeName]);
}

function lineWithinMaxBytes(attributes: LineAttributes): string {
	let lineBytes = serializedBytes(attributes) + '\n'.length;
	for (const step of TRUNCATION_STEPS)
		for (const cut of step(attributes, lineBytes)) {
			if (lineBytes <= LOG_LINE_MAX_BYTES) return JSON.stringify(attributes);
			if (cut.truncatable.length > ELLIPSIS.length)
				lineBytes = applyCut(attributes, cut, lineBytes);
		}
	return JSON.stringify(attributes);
}

const UNWRITABLE = 'Log line could not be written';

/** A line that cannot be written becomes one at level error that says why, so that it gets fixed. */
export function lineOf(
	resource: ServiceResource,
	masking: Masking,
	level: LogLevel,
	eventName: string,
	given: readonly LogAttributes[]
): string {
	try {
		return lineWithinMaxBytes(lineAttributes(resource, masking, level, eventName, given));
	} catch (failure) {
		try {
			return lineWithinMaxBytes(
				lineAttributes(resource, masking, 'error', `${UNWRITABLE}: ${eventName}`, [
					{ error: failure }
				])
			);
		} catch {
			return JSON.stringify(envelope(resource, 'error', UNWRITABLE));
		}
	}
}
