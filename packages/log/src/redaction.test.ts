import { beforeEach, describe, expect, it } from 'vitest';
import { createLog, LOG_LINE_MAX_BYTES, type LogOptions } from './index.ts';

let writtenLines: string[] = [];
beforeEach(() => {
	writtenLines = [];
});

const logWith = (redact?: LogOptions['redact']) =>
	createLog({
		name: 'probe',
		version: 'v',
		redact,
		output: (writtenLine, _level, written) => {
			writtenLines.push(writtenLine);
			written();
		}
	});

const parsedLines = (): Record<string, unknown>[] =>
	writtenLines.map((line) => JSON.parse(line) as Record<string, unknown>);

describe('what every service masks', () => {
	it('masks the values under names that carry a secret, in a thrown value, in a cause and in the caller’s own attributes, but not a number, a boolean or null', () => {
		const log = logWith();
		log.error('Fetch failed', {
			error: new Error('401', {
				cause: {
					status: 401,
					headers: { Authorization: 'Bearer ghp_hidden1', 'set-cookie': 'sid=2' }
				}
			})
		});
		log.error('Thrown value is no Error', {
			error: { reason: 'broken', refresh_token: 'hidden3', usage: { input_tokens: 99 } }
		});
		log.info('With attributes', {
			api_key: 'hidden4',
			password: 'hidden6',
			tokens: 1234,
			cookies_set: false,
			sessionToken: null,
			response: { status: 403, body: { client_secret: 'hidden5', error: 'denied' } }
		});
		expect(writtenLines.join('')).not.toMatch(/hidden|sid=2/);
		const [cause, thrown, attributes] = parsedLines();
		expect(cause?.['exception.stacktrace']).toContain(
			'[cause] {"status":401,"headers":{"Authorization":"[redacted]","set-cookie":"[redacted]"}}'
		);
		expect(thrown?.['exception.message']).toBe(
			'{"reason":"broken","refresh_token":"[redacted]","usage":{"input_tokens":99}}'
		);
		expect(attributes).toMatchObject({
			api_key: '[redacted]',
			password: '[redacted]',
			tokens: 1234,
			cookies_set: false,
			sessionToken: null,
			response: '{"status":403,"body":{"client_secret":"[redacted]","error":"denied"}}'
		});
	});

	it('writes the credentials of a URL into no line, wherever it stands', () => {
		const urlWithPassword = 'postgresql://app:strictly-secret@db.example:5432/app';
		logWith().error(`Connecting to ${urlWithPassword}`, {
			url: urlWithPassword,
			urls: [urlWithPassword],
			error: new Error('turn', {
				cause: Object.assign(new TypeError(`Invalid URL ${urlWithPassword}`), {
					input: urlWithPassword
				})
			})
		});
		expect(writtenLines.join('')).not.toContain('strictly');
		expect(parsedLines()[0]).toMatchObject({
			msg: 'Connecting to postgresql://app:[redacted]@db.example:5432/app',
			url: 'postgresql://app:[redacted]@db.example:5432/app'
		});
	});

	it('masks a password under an empty user, and a userinfo without one as a token', () => {
		logWith().info('Connecting', {
			cache: 'redis://:strictly-secret@cache.example:6379',
			remote: 'https://ghp_strictlysecret01@git.example.org/o/r.git',
			host: 'https://git.example.org:443/o/r.git'
		});
		expect(writtenLines.join('')).not.toContain('strictly');
		expect(parsedLines()[0]).toMatchObject({
			cache: 'redis://:[redacted]@cache.example:6379',
			remote: 'https://[redacted]@git.example.org/o/r.git',
			host: 'https://git.example.org:443/o/r.git'
		});
	});

	it('masks the credentials of a URL before it truncates a line, so that a cut inside the password leaves none of it', () => {
		const log = logWith();
		const filler = 'x'.repeat(LOG_LINE_MAX_BYTES);
		log.warn('Long', { output: filler });
		const keptCharacters = String(parsedLines()[0]?.output).indexOf('…');
		const urlUntilInsidePassword = 'postgresql://app:strictly';
		const urlStart = keptCharacters - urlUntilInsidePassword.length;
		log.warn('Long', {
			output: `${'x'.repeat(urlStart)}${urlUntilInsidePassword}-secret@db.example:5432/app${filler}`
		});
		expect(String(parsedLines()[1]?.output).slice(urlStart)).toMatch(
			/^postgresql:\/\/app:\[redac.*…$/
		);
		expect(writtenLines[1]).not.toContain('strictly');
	});
});

describe('what a service masks beyond that', () => {
	it('masks a field it names, or whose name its pattern matches, whatever the value, at any depth and in a child', () => {
		const log = logWith({ fields: ['email', 'rating', 'level', /memberid$/i] });
		log.child({ fromMemberId: 'm_1' }).info('Rated', {
			email: 'a@example.org',
			rating: 5,
			level: 2,
			team: { MEMBERID: 'm_2', members: [{ email: 'c@example.org' }] },
			teamId: 't_1',
			memberCount: 2
		});
		expect(parsedLines()[0]).toEqual({
			time: expect.any(String),
			level: 'info',
			msg: 'Rated',
			'service.name': 'probe',
			'service.version': 'v',
			trace_id: expect.any(String),
			fromMemberId: '[redacted]',
			email: '[redacted]',
			rating: '[redacted]',
			team: '{"MEMBERID":"[redacted]","members":[{"email":"[redacted]"}]}',
			teamId: 't_1',
			memberCount: 2
		});
	});

	it('masks text it names, or that its pattern matches, in a value, the event name, and each error’s message and stack', () => {
		const log = logWith({
			text: ['s3cr3t-value', /\btok_[A-Za-z0-9_-]{16,}\b/, /(?<=\nparams: )[\s\S]*?(?=\n\s+at |$)/]
		});
		const failedQuery = new Error('Failed query: select 1 where "id" = $1\nparams: m_1 Ida', {
			cause: new Error('refresh_token=s3cr3t-value rejected')
		});
		log.error('Sent with s3cr3t-value', {
			error: failedQuery,
			debugInfo: 'delivered using tok_AbCdEfGh12345678',
			tags: ['plain', 'tok_AbCdEfGh12345678']
		});
		expect(writtenLines.join('')).not.toMatch(/s3cr3t|tok_AbCd|Ida/);
		const [line] = parsedLines();
		expect(line).toMatchObject({
			msg: 'Sent with [redacted]',
			debugInfo: 'delivered using [redacted]',
			tags: '["plain","[redacted]"]',
			'exception.message':
				'Failed query: select 1 where "id" = $1\nparams: [redacted]: refresh_token=[redacted] rejected'
		});
		expect(line?.['exception.stacktrace']).toMatch(
			/^Error: Failed query: select 1 where "id" = \$1\nparams: \[redacted\]\n {4}at .*\n\[cause\] Error: refresh_token=\[redacted\] rejected\n {4}at /s
		);
	});

	it('takes a pattern as it is meant whatever its flags, and leaves an empty text alone', () => {
		const log = logWith({ fields: [/memberid$/gi], text: [/secret/y, ''] });
		for (let i = 0; i < 3; i++) log.info('Again', { partnerMemberId: 'm_1' });
		for (let i = 0; i < 3; i++) log.info('Again', { note: 'a secret, a secret' });
		expect(parsedLines().map((line) => line.partnerMemberId ?? line.note)).toEqual([
			...Array<string>(3).fill('[redacted]'),
			...Array<string>(3).fill('a [redacted], a [redacted]')
		]);
	});
});
