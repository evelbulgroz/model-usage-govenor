import {
	assertStrictModeSchemaCompleteness,
	matchesSchema,
	validateSchemaDefinition,
	type StructuredOutputSchema,
} from '../governor/structured-output-schema.ts';

const MAX_EVENT_BYTES = 1_048_576;
const MAX_FINAL_BYTES = 65_536;
const REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const;
type ReasoningEffort = typeof REASONING_EFFORTS[number];

export function assertCodexReasoningEffort(effort: unknown): asserts effort is ReasoningEffort | undefined {
	if (effort !== undefined && !REASONING_EFFORTS.some((value) => value === effort)) {
		throw new TypeError('Expected a supported Codex reasoning effort');
	}
}

export interface CodexSegmentRequest {
	readonly operationId: string;
	readonly attemptId: string;
	readonly prompt: string;
	readonly reasoningEffort?: ReasoningEffort;
	readonly structuredOutputSchema: StructuredOutputSchema;
	readonly signal: AbortSignal;
	readonly usageLimitReached?: (usage: CodexTurnUsage) => boolean;
}

export interface CodexSegmentLease {
	readonly operationId: string;
	readonly attemptId: string;
}

export interface CodexInvocation extends CodexSegmentLease {
	readonly stdin: string;
	readonly schema: StructuredOutputSchema;
	argv(files: { schemaPath: string; finalOutputPath: string }): readonly string[];
}

export interface CodexProcess {
	readonly stdout: AsyncIterable<Uint8Array>;
	/** Quiescence includes fencing the tool bridge, even after normal exit. */
	readonly exit: Promise<{
		readonly outcome: 'clean' | 'limit-stop' | 'transport';
		readonly quiescent: boolean;
	}>;
	readFinalOutput(): AsyncIterable<Uint8Array>;
}

/** The governor supplies this capability only after durable admission. */
export interface CodexLaunchSupervisor {
	launch(invocation: CodexInvocation, signal: AbortSignal): CodexProcess | 'proven-not-launched';
	/** Fence and drain the bridge, terminate the process tree, and verify quiescence. */
	stop(lease: CodexSegmentLease): Promise<'quiescent' | 'unverified'>;
}

export interface CodexTurnUsage {
	readonly inputTokens: number;
	readonly cachedInputTokens: number;
	readonly cacheWriteInputTokens: number | null;
	readonly outputTokens: number;
	readonly reasoningOutputTokens: number;
}

type UsageEvidence =
	| { readonly usageAccountingSource: 'codex-turn-usage'; readonly usageCompleteness: 'complete' | 'partial'; readonly usage: CodexTurnUsage }
	| { readonly usageAccountingSource: 'reservation-hold' | 'proven-no-execution'; readonly usageCompleteness: 'missing' };

export type CodexSegmentResult = UsageEvidence & (
	| { readonly status: 'succeeded'; readonly output: unknown; readonly quiescence: 'verified' }
	| {
		readonly status: 'failed';
		readonly outcome: 'cancelled' | 'limit-stop' | 'malformed-output' | 'transport';
		readonly quiescence: 'verified' | 'unverified';
		readonly executionProvenFalse?: true;
	}
);

function object(value: unknown): Record<string, unknown> | undefined {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function count(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function observedUsage(value: unknown): UsageEvidence | undefined {
	const tokens = object(value);
	const inputTokens = count(tokens?.input_tokens);
	const cachedInputTokens = count(tokens?.cached_input_tokens);
	const cacheWriteInputTokens = count(tokens?.cache_write_input_tokens) ?? null;
	const outputTokens = count(tokens?.output_tokens);
	const reasoningOutputTokens = count(tokens?.reasoning_output_tokens);
	if (
		inputTokens === undefined || cachedInputTokens === undefined ||
		outputTokens === undefined || reasoningOutputTokens === undefined ||
		cachedInputTokens > inputTokens || reasoningOutputTokens > outputTokens ||
		(tokens?.cache_write_input_tokens !== undefined && cacheWriteInputTokens === null)
	) return undefined;
	return {
		usageAccountingSource: 'codex-turn-usage',
		usageCompleteness: cacheWriteInputTokens === null ? 'partial' : 'complete',
		usage: { inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens, reasoningOutputTokens },
	};
}

const held = { usageAccountingSource: 'reservation-hold', usageCompleteness: 'missing' } as const;

class CodexProtocolError extends Error {}

async function* boundedText(source: AsyncIterable<Uint8Array>, limit: number): AsyncGenerator<string> {
	const decoder = new TextDecoder('utf-8', { fatal: true });
	let bytes = 0;
	for await (const chunk of source) {
		bytes += chunk.byteLength;
		if (bytes > limit) throw new CodexProtocolError();
		try {
			yield decoder.decode(chunk, { stream: true });
		} catch {
			throw new CodexProtocolError();
		}
	}
	let tail: string;
	try {
		tail = decoder.decode();
	} catch {
		throw new CodexProtocolError();
	}
	if (tail) yield tail;
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw new CodexProtocolError();
	}
}

async function* events(source: AsyncIterable<Uint8Array>): AsyncGenerator<Record<string, unknown>> {
	let pending = '';
	for await (const text of boundedText(source, MAX_EVENT_BYTES)) {
		const lines = (pending + text).split('\n');
		pending = lines.pop() ?? '';
		for (const line of lines) {
			if (line.trim()) yield parseEvent(line);
		}
	}
	if (pending.trim()) yield parseEvent(pending);
}

function parseEvent(line: string): Record<string, unknown> {
	const event = object(parseJson(line));
	if (typeof event?.type !== 'string' || !event.type) throw new CodexProtocolError();
	return event;
}

function invocationFor(request: CodexSegmentRequest, model: string): CodexInvocation {
	const schema = structuredClone(request.structuredOutputSchema);
	return {
		operationId: request.operationId,
		attemptId: request.attemptId,
		stdin: request.prompt,
		schema,
		argv({ schemaPath, finalOutputPath }) {
			return [
				'exec', '--config', 'approval_policy="never"', '--sandbox', 'read-only',
				'--skip-git-repo-check', '--ignore-user-config', '--ephemeral', '--json', '--model', model,
				...(request.reasoningEffort === undefined ? [] : ['--config', `model_reasoning_effort="${request.reasoningEffort}"`]),
				'--output-schema', schemaPath, '--output-last-message', finalOutputPath, '-',
			];
		},
	};
}

function prelaunchFailure(outcome: 'cancelled' | 'malformed-output' | 'transport'): CodexSegmentResult {
	return {
		status: 'failed', outcome, quiescence: 'verified', executionProvenFalse: true,
		usageAccountingSource: 'proven-no-execution', usageCompleteness: 'missing',
	};
}

/** Not a ModelAdapter: single-call reservations cannot account for this transport. */
export class CodexSegmentAdapter {
	readonly #model: string;
	readonly #supervisor: CodexLaunchSupervisor;

	constructor({ model, supervisor }: { model: string; supervisor: CodexLaunchSupervisor }) {
		if (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(model)) {
			throw new TypeError('Expected a pinned Codex model');
		}
		if (typeof supervisor?.launch !== 'function' || typeof supervisor?.stop !== 'function') {
			throw new TypeError('Expected a Codex launch supervisor');
		}
		this.#model = model;
		this.#supervisor = supervisor;
	}

	async execute(request: CodexSegmentRequest): Promise<CodexSegmentResult> {
		if (request.signal.aborted) return prelaunchFailure('cancelled');
		let invocation: CodexInvocation;
		try {
			if (
				typeof request.operationId !== 'string' || !request.operationId.trim() ||
				typeof request.attemptId !== 'string' || !request.attemptId.trim() ||
				typeof request.prompt !== 'string' || !request.prompt.trim()
			) return prelaunchFailure('malformed-output');
			validateSchemaDefinition(request.structuredOutputSchema);
			assertStrictModeSchemaCompleteness(request.structuredOutputSchema);
			assertCodexReasoningEffort(request.reasoningEffort);
			invocation = invocationFor(request, this.#model);
		} catch {
			return prelaunchFailure('malformed-output');
		}
		let quiescence: 'verified' | 'unverified' = 'unverified';
		let evidence: UsageEvidence = held;
		let started = false;
		let completed = false;
		let streamComplete = false;
		let invalidateUsage = false;
		let stopped = false;
		const usableEvidence = (): UsageEvidence => {
			if (invalidateUsage) return held;
			if (!streamComplete && evidence.usageAccountingSource === 'codex-turn-usage') {
				return { ...evidence, usageCompleteness: 'partial' };
			}
			return evidence;
		};
		const run = async (): Promise<CodexSegmentResult> => {
			const process = this.#supervisor.launch(invocation, request.signal);
			if (process === 'proven-not-launched') return prelaunchFailure('transport');
			const exit = process.exit.catch(() => ({ outcome: 'transport', quiescent: false } as const));
			for await (const event of events(process.stdout)) {
				if (stopped) throw new CodexProtocolError();
				if (event.type === 'turn.failed' || event.type === 'error') {
					return { ...usableEvidence(), status: 'failed', outcome: 'transport', quiescence };
				}
				if (event.type === 'turn.started') {
					if (started || completed) {
						invalidateUsage = true;
						throw new CodexProtocolError();
					}
					started = true;
				}
				if (event.type === 'turn.completed') {
					if (!started || completed) {
						invalidateUsage = true;
						throw new CodexProtocolError();
					}
					completed = true;
					evidence = observedUsage(event.usage) ?? held;
					if (evidence.usageAccountingSource === 'codex-turn-usage' && request.usageLimitReached?.(evidence.usage)) {
						return { ...usableEvidence(), status: 'failed', outcome: 'limit-stop', quiescence };
					}
				}
			}
			streamComplete = true;
			const terminal = await exit;
			quiescence = terminal.quiescent ? 'verified' : 'unverified';
			if (terminal.outcome !== 'clean' || !terminal.quiescent) {
				const outcome = terminal.outcome === 'limit-stop' ? 'limit-stop' : 'transport';
				return { ...evidence, status: 'failed', outcome, quiescence };
			}
			if (!completed || stopped) throw new CodexProtocolError();
			let final = '';
			for await (const text of boundedText(process.readFinalOutput(), MAX_FINAL_BYTES)) {
				if (stopped) throw new CodexProtocolError();
				final += text;
			}
			const output = parseJson(final);
			if (!matchesSchema(output, invocation.schema)) throw new CodexProtocolError();
			return { ...evidence, status: 'succeeded', output, quiescence: 'verified' };
		};
		let onAbort: (() => void) | undefined;
		const cancelled = new Promise<CodexSegmentResult>((resolve) => {
			onAbort = () => resolve({ ...usableEvidence(), status: 'failed', outcome: 'cancelled', quiescence });
			request.signal.addEventListener('abort', onAbort, { once: true });
		});
		try {
			const result = await Promise.race([
				cancelled,
				run().catch((error: unknown): CodexSegmentResult => ({
					...usableEvidence(), status: 'failed',
					outcome: error instanceof CodexProtocolError ? 'malformed-output' : 'transport',
					quiescence,
				})),
			]);
			if (result.status === 'succeeded' || result.quiescence === 'verified') return result;
			stopped = true;
			try {
				return {
					...result,
					quiescence: await this.#supervisor.stop(invocation) === 'quiescent' ? 'verified' : 'unverified',
				};
			} catch {
				return result;
			}
		} finally {
			if (onAbort) request.signal.removeEventListener('abort', onAbort);
		}
	}
}
