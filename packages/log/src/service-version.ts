/** `service.version` from OpenTelemetry's OTEL_RESOURCE_ATTRIBUTES, or `unknown` where nobody set it. */
export function serviceVersionFrom(otelResourceAttributes: string | undefined): string {
	for (const pair of (otelResourceAttributes ?? '').split(',')) {
		const equalsIndex = pair.indexOf('=');
		const value = pair.slice(equalsIndex + 1).trim();
		if (
			equalsIndex === -1 ||
			pair.slice(0, equalsIndex).trim() !== 'service.version' ||
			value === ''
		)
			continue;
		try {
			return decodeURIComponent(value);
		} catch {
			return value;
		}
	}
	return 'unknown';
}
