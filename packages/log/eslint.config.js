import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import prettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

export default defineConfig(
	{ ignores: ['dist/'] },
	js.configs.recommended,
	tseslint.configs.strictTypeChecked,
	{
		languageOptions: {
			parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname }
		}
	},
	{
		files: ['src/**/*.ts'],
		ignores: ['src/**/*.test.ts'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					patterns: [
						{
							regex: '^(?!node:|\\.)',
							message:
								'Only node: modules: a service bundles the package into one file or copies it into an image without node_modules, and the package brings nothing foreign into every service.'
						}
					]
				}
			]
		}
	},
	{
		files: ['src/**/*.test.ts'],
		rules: {
			// Matchers such as expect.any() are typed any, and a test checks the values itself.
			'@typescript-eslint/no-unsafe-assignment': 'off'
		}
	},
	{
		files: ['eslint.config.js'],
		extends: [tseslint.configs.disableTypeChecked]
	},
	prettier
);
