/**
 * What a service masks beyond what every service masks: names of its domain and its own secrets.
 * Every service masks a value under a name such as `password`, `token` or `authorization`, and the
 * credentials in a URL. A string stands for itself; a pattern masks what it matches, without regard
 * to its flags g and y.
 */
export interface Redaction {
	/** A field under such a name is masked whatever its value, at any depth. */
	readonly fields?: ReadonlyArray<string | RegExp>;
	/** Such text is masked wherever it stands: in a value, the event name, an error's message and stack. */
	readonly text?: ReadonlyArray<string | RegExp>;
}

export interface Masking {
	readonly masks: (name: string, value: unknown) => boolean;
	readonly text: (text: string) => string;
}

export const REDACTED = '[redacted]';

const SECRET_NAME =
	/authorization|cookie|passw|secret|token|api[-_]?key|private[-_]?key|credential/i;

/** A user's password, also under an empty user; a userinfo without one is a token as a whole. */
const URL_CREDENTIALS = /\/\/(?:([^/\s:@]*):)?[^/\s@]+@/g;

const withoutUrlCredentials = (text: string): string =>
	text.replace(URL_CREDENTIALS, (_credentials, user: string | undefined) =>
		user === undefined ? `//${REDACTED}@` : `//${user}:${REDACTED}@`
	);

/** A number, a boolean or nothing is no secret: so a counter such as `tokens` stays. */
const mayBeSecret = (value: unknown): boolean =>
	typeof value !== 'number' && typeof value !== 'boolean' && value !== null && value !== undefined;

/** Without g and y, which make a pattern remember where it last matched. */
const statelessFlags = (pattern: RegExp): string => pattern.flags.replace(/[gy]/g, '');

export function maskingFor({ fields = [], text = [] }: Redaction = {}): Masking {
	const names = new Set(fields.filter((field) => typeof field === 'string'));
	const namePatterns = fields
		.filter((field) => field instanceof RegExp)
		.map((pattern) => new RegExp(pattern.source, statelessFlags(pattern)));
	const textRules = text
		.filter((rule) => rule !== '')
		.map((rule) =>
			typeof rule === 'string' ? rule : new RegExp(rule.source, `${statelessFlags(rule)}g`)
		);
	return {
		masks: (name, value) =>
			names.has(name) ||
			namePatterns.some((pattern) => pattern.test(name)) ||
			(SECRET_NAME.test(name) && mayBeSecret(value)),
		text: (value) =>
			withoutUrlCredentials(
				textRules.reduce<string>((masked, rule) => masked.replaceAll(rule, REDACTED), value)
			)
	};
}
