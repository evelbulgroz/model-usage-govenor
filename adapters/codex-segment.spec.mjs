import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CodexSegmentAdapter } from './codex-segment.ts';

const schema = {
	type: 'object',
	properties: { message: { type: 'string' } },
	required: ['message'],
	additionalProperties: false,
};
const usage = {
	input_tokens: 11322,
	cached_input_tokens: 9088,
	cache_write_input_tokens: 0,
	output_tokens: 5,
	reasoning_output_tokens: 0,
};
const terminal = JSON.stringify({ type: 'turn.completed', usage });
const started = '{"type":"turn.started"}\n';
const stdout = started + terminal + '\n';

async function* bytes(text) {
	const value = Buffer.from(text);
	for (let i = 0; i < value.length; i += 13) yield value.subarray(i, i + 13);
}

function fixture(options = {}) {
	const launches = [];
	const stops = [];
	const adapter = new CodexSegmentAdapter({
		model: 'gpt-fixture',
		supervisor: {
			launch(invocation) {
				launches.push(invocation);
				if (options.launch) return options.launch();
				return {
					stdout: options.stream ?? bytes(options.stdout ?? stdout),
					exit: Promise.resolve(options.exit ?? { outcome: 'clean', quiescent: true }),
					readFinalOutput: () => bytes(options.final ?? '{"message":"Grüße"}'),
				};
			},
			async stop(lease) {
				stops.push([lease.operationId, lease.attemptId]);
				return options.stop ? options.stop() : 'quiescent';
			},
		},
	});
	const request = {
		operationId: 'scope/run/task/1',
		attemptId: 'reservation-1',
		prompt: '- user text is piped, not parsed as flags',
		structuredOutputSchema: schema,
		signal: new AbortController().signal,
	};
	return { launches, stops, request, execute: (overrides = {}) => adapter.execute({ ...request, ...overrides }) };
}

test('decodes one completed turn and the structured final file without treating the turn as a physical call', async () => {
	const f = fixture();
	assert.deepEqual(await f.execute(), {
		status: 'succeeded',
		output: { message: 'Grüße' },
		quiescence: 'verified',
		usageAccountingSource: 'codex-turn-usage',
		usageCompleteness: 'complete',
		usage: {
			inputTokens: 11322, cachedInputTokens: 9088, cacheWriteInputTokens: 0,
			outputTokens: 5, reasoningOutputTokens: 0,
		},
	});
	assert.deepEqual(f.stops, []);
	assert.equal(f.launches.length, 1);
	const [launch] = f.launches;
	assert.equal(launch.stdin, f.request.prompt);
	assert.deepEqual(launch.schema, schema);
	assert.deepEqual(launch.argv({ schemaPath: '/private/schema.json', finalOutputPath: '/private/result.json' }), [
		'exec', '--config', 'approval_policy="never"', '--sandbox', 'read-only',
		'--skip-git-repo-check', '--ignore-user-config', '--ephemeral', '--json', '--model', 'gpt-fixture',
		'--output-schema', '/private/schema.json', '--output-last-message', '/private/result.json', '-',
	]);
});

test('missing or inconsistent usage keeps a hold and absent cache-write accounting is not zero', async () => {
	for (const metrics of [null, { ...usage, cached_input_tokens: 20000 }, { ...usage, cache_write_input_tokens: -1 }]) {
		const result = await fixture({ stdout: started + JSON.stringify({ type: 'turn.completed', usage: metrics }) }).execute();
		assert.equal(result.status, 'succeeded');
		assert.equal(result.usageAccountingSource, 'reservation-hold');
		assert.equal('usage' in result, false);
	}
	const { cache_write_input_tokens: _omitted, ...remaining } = usage;
	const result = await fixture({ stdout: started + JSON.stringify({ type: 'turn.completed', usage: remaining }) }).execute();
	assert.equal(result.usageCompleteness, 'partial');
	assert.equal(result.usage.cacheWriteInputTokens, null);
});

test('rejects missing input and a pre-cancelled invocation without launching', async () => {
	const f = fixture();
	for (const overrides of [
		{ prompt: '' }, { operationId: null }, { structuredOutputSchema: null }, { signal: AbortSignal.abort() },
	]) {
		const result = await f.execute(overrides);
		assert.equal(result.status, 'failed');
		assert.equal(result.executionProvenFalse, true);
	}
	assert.equal(f.launches.length, 0);
	assert.deepEqual(f.stops, []);
});

test('rejects invalid final schema, empty completion, malformed or oversized output, and a second turn', async () => {
	for (const options of [
		{ final: '{"message":1}' }, { final: '' }, { final: 'x'.repeat(65_537) },
		{ stdout: '' }, { stdout: 'malformed\n' },
		{ stream: (async function* () { yield Buffer.alloc(1_048_577); })() },
		{ stdout: stdout + terminal }, { stdout: stdout + started },
	]) {
		const result = await fixture(options).execute();
		assert.equal(result.status, 'failed');
		assert.equal(result.outcome, 'malformed-output');
		assert.equal('executionProvenFalse' in result, false);
		if (options.stdout?.startsWith(stdout)) assert.equal(result.usageAccountingSource, 'reservation-hold');
	}
});

test('keeps failure telemetry, distinguishes a limit stop, and does not emit provider text', async () => {
	const f = fixture({ stdout: started + '{"type":"turn.failed","error":{"message":"private text"}}' });
	const failed = await f.execute();
	assert.equal(failed.outcome, 'transport');
	assert.equal(failed.usageAccountingSource, 'reservation-hold');
	assert.doesNotMatch(JSON.stringify(failed), /private text/);
	assert.deepEqual(f.stops, [['scope/run/task/1', 'reservation-1']]);
	const truncated = await fixture({ stdout: stdout + 'incomplete event' }).execute();
	assert.equal(truncated.usageCompleteness, 'partial');
	const limited = await fixture({ exit: { outcome: 'limit-stop', quiescent: true } }).execute();
	assert.equal(limited.outcome, 'limit-stop');
	assert.equal(limited.usageAccountingSource, 'codex-turn-usage');
});

test('does not release an ambiguous launch or cancellation with unverified quiescence', async () => {
	const ambiguous = fixture({
		launch() { throw new Error('spawn may already have occurred'); },
		stop: () => 'unverified',
	});
	const failed = await ambiguous.execute();
	assert.equal(failed.quiescence, 'unverified');
	assert.equal(failed.usageAccountingSource, 'reservation-hold');
	assert.equal('executionProvenFalse' in failed, false);
	assert.equal(ambiguous.stops.length, 1);

	const controller = new AbortController();
	let finishStream;
	const stream = (async function* () {
		await new Promise((resolve) => { finishStream = resolve; });
	})();
	const cancelled = fixture({ stream, stop() { finishStream(); return 'unverified'; } });
	const pending = cancelled.execute({ signal: controller.signal });
	controller.abort();
	const result = await pending;
	assert.equal(result.outcome, 'cancelled');
	assert.equal(result.quiescence, 'unverified');
	assert.equal(result.usageAccountingSource, 'reservation-hold');
	assert.equal(cancelled.stops.length, 1);
});

test('honors explicit supervisor evidence that no process started', async () => {
	const f = fixture({ launch: () => 'proven-not-launched' });
	const result = await f.execute();
	assert.equal(result.status, 'failed');
	assert.equal(result.executionProvenFalse, true);
	assert.deepEqual(f.stops, []);
});
