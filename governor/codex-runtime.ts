import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createConnection } from 'node:net';
import path from 'node:path';
import { CodexSegmentAdapter, type CodexProcess, type CodexSegmentRequest, type CodexSegmentResult } from '../adapters/codex-segment.ts';
import { startPilotConnectRelay } from '../adapters/pilot-connect-relay.ts';
import { startPilotTaskBridgeRelay } from '../adapters/pilot-task-bridge-relay.ts';
import { buildTaskSandbox, taskSandboxConfigHash, webPkiBundle } from '../adapters/pilot-task-sandbox.ts';
import { bindingDigest, taskSegmentEndpointDigest, validateBridgeAcknowledgement, type BridgeDrainAcknowledgement, type TaskSegmentBridgeLease } from '../policy/implementation-contract.ts';
import type { SegmentObservation, SegmentProcessIdentity } from '../ledger/implementation-records.ts';
import { createPilotCgroup, openPilotCgroup, recoverPilotCgroup, validateSegmentCgroupRoot, type PilotCgroup } from './pilot-cgroup.ts';
import { launchGatedPilotProcess } from './pilot-process-gate.ts';
import { MAX_MODEL_OBSERVATION_BYTES, observeSegmentModel } from './segment-model-observation.ts';

export interface TaskSegmentBridgeProvider {
	connect(lease: TaskSegmentBridgeLease, maxBridgeCalls: number, signal: AbortSignal): Promise<{ url: string; token: string }>;
	revokeAndDrain(lease: TaskSegmentBridgeLease, signal: AbortSignal): Promise<BridgeDrainAcknowledgement | undefined>;
}

export interface CodexRuntimeConfiguration {
	binary: string;
	companion: string;
	ca: string;
	version: string;
	artifactRoot: string;
	delegatedRoot: string;
	credentialEnv: string;
}

export type SegmentClosure = { bridge: BridgeDrainAcknowledgement; processDigest: string };
export interface CodexRuntime {
	assess(): { digest: string; credentialAvailable: boolean };
	verifyIsolation?(): void;
	run(input: {
		request: CodexSegmentRequest;
		expectedRuntimeDigest: string;
		model: string;
		lease: TaskSegmentBridgeLease;
		maxBridgeCalls: number;
		bridge: TaskSegmentBridgeProvider;
		recordIdentity(identity: SegmentProcessIdentity): void;
		authorizeDispatch(): void;
		recordObservation(observation: SegmentObservation | null): void;
	}): Promise<{
		result?: CodexSegmentResult;
		closure?: SegmentClosure;
		observation?: SegmentObservation | null;
		dispose?(): void;
	}>;
	recover(lease: TaskSegmentBridgeLease, bridge: TaskSegmentBridgeProvider, identity?: SegmentProcessIdentity): Promise<SegmentClosure | undefined>;
}

const cleanupTimeoutMs = 5_000;

async function untilAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	let abort: (() => void) | undefined;
	try {
		return await Promise.race([work, new Promise<never>((_, reject) => {
			abort = () => reject(signal.reason);
			if (signal.aborted) abort();
			else signal.addEventListener('abort', abort, { once: true });
		})]);
	} finally {
		if (abort) signal.removeEventListener('abort', abort);
	}
}

function hashFile(file: string): string {
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || (stat.mode & 0o022) !== 0 || stat.size > 1024 * 1024 * 1024) throw new TypeError('Unqualified runtime file');
		const hash = createHash('sha256');
		const chunk = Buffer.alloc(65_536);
		for (let n = fs.readSync(fd, chunk); n > 0; n = fs.readSync(fd, chunk)) hash.update(chunk.subarray(0, n));
		return hash.digest('hex');
	} finally {
		fs.closeSync(fd);
	}
}

function readPrivateArtifact(file: string, limit: number, expected?: { dev: bigint; ino: bigint }): Buffer {
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const stat = fs.fstatSync(fd, { bigint: true });
		if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid?.() ?? -1) ||
			stat.size > BigInt(limit) || (expected && (expected.ino !== stat.ino || expected.dev !== stat.dev))) {
			throw new TypeError('Invalid Codex artifact identity or size');
		}
		const bytes = Buffer.alloc(limit + 1);
		const n = fs.readSync(fd, bytes);
		if (n > limit) throw new TypeError('Codex artifact exceeded its bound');
		return bytes.subarray(0, n);
	} finally {
		fs.closeSync(fd);
	}
}

function privateRoot(directory: string): void {
	if (!path.isAbsolute(directory) || fs.realpathSync(directory) !== directory) throw new TypeError('Use a canonical private artifact root');
	const stat = fs.lstatSync(directory);
	if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new TypeError('Use a private artifact root');
}

async function closeBoundSegment(
	lease: TaskSegmentBridgeLease, provider: TaskSegmentBridgeProvider, group?: PilotCgroup,
	childExited?: Promise<void>, noProcess = false,
): Promise<SegmentClosure | undefined> {
	let bridge: BridgeDrainAcknowledgement | undefined;
	const processDigest = await recoverPilotCgroup({
		cgroup: group, timeoutMs: cleanupTimeoutMs, helperExited: childExited,
		async fenceBridge(signal) {
			const acknowledgement = await provider.revokeAndDrain(lease, signal);
			bridge = validateBridgeAcknowledgement(acknowledgement, lease);
			return bindingDigest(bridge);
		},
	});
	if (!bridge || (!processDigest && !noProcess)) return;
	return { bridge, processDigest: processDigest ?? bindingDigest({ lease, noProcess: true }) };
}

export function createCodexRuntime(
	configuration: CodexRuntimeConfiguration,
	dial: Parameters<typeof startPilotConnectRelay>[0]['dial'] = (host, port) => createConnection({ host, port }),
): CodexRuntime {
	const pins = Object.freeze({ ...configuration });
	if (pins.version !== '0.178.0' ||
		!/^CODEX_[A-Z0-9_]+$/.test(pins.credentialEnv) ||
		![pins.binary, pins.companion, pins.ca].every(file => path.isAbsolute(file))) {
		throw new TypeError('Invalid Codex installation or credential slot');
	}
	const key = () => {
		const value = process.env[pins.credentialEnv];
		return value && /^[\x21-\x7e]{1,2048}$/.test(value) ? value : undefined;
	};
	const assess = () => {
		privateRoot(pins.artifactRoot);
		validateSegmentCgroupRoot(pins.delegatedRoot);
		fs.accessSync(pins.delegatedRoot, fs.constants.W_OK | fs.constants.X_OK);
		const [binaryHash, companionHash, caHash, ...hostHashes] = [
			pins.binary, pins.companion, pins.ca, webPkiBundle, process.execPath, '/usr/bin/bwrap', '/usr/sbin/ip',
		].map(file => hashFile(fs.realpathSync(file)));
		return {
			digest: bindingDigest({
				pins, hostHashes, isolation: taskSandboxConfigHash({ version: pins.version, binaryHash, companionHash, caHash }),
			}),
			credentialAvailable: key() !== undefined,
		};
	};
	return {
		assess,
		verifyIsolation() {
			execFileSync('/usr/bin/bwrap', [
				'--unshare-all', '--die-with-parent', '--new-session',
				'--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
				'--proc', '/proc', '--dev', '/dev', '--', '/usr/bin/true',
			], { env: {}, stdio: 'ignore', timeout: cleanupTimeoutMs });
		},
		async run({ request, expectedRuntimeDigest, model, lease, maxBridgeCalls, bridge, recordIdentity, authorizeDispatch, recordObservation }) {
			const runtime = assess();
			const apiKey = key();
			if (runtime.digest !== expectedRuntimeDigest || !runtime.credentialAvailable || !apiKey) throw new Error('Codex runtime or credentials changed');
			const group = createPilotCgroup(pins.delegatedRoot);
			const { bootId, device, inode, cgroupPath: name } = group.identity;
			const scratch = path.join(pins.artifactRoot, name);
			const relays = new AbortController();
			let relayRoot: string | undefined;
			let launch: ReturnType<typeof launchGatedPilotProcess> | undefined;
			let closing: Promise<SegmentClosure | undefined> | undefined;
			let privateObservation: { dev: bigint; ino: bigint } | undefined;
			let observationFile: string | undefined;
			let checkpoint: NodeJS.Timeout | undefined;
			let lastDigest: string | null | undefined;
			const readObservation = () => observationFile && privateObservation
				? observeSegmentModel(readPrivateArtifact(observationFile, MAX_MODEL_OBSERVATION_BYTES, privateObservation)) ?? null
				: undefined;
			const saveObservation = () => {
				try {
					const observed = readObservation();
					const digest = observed?.evidenceDigest ?? null;
					if (observed === undefined || lastDigest === digest || (lastDigest === undefined && !observed)) return;
					recordObservation(observed?.model ? { ...observed, modelCoverage: 'partial' } : observed);
					lastDigest = digest;
				} catch { /* Recheck the bound artifact on the next sample or at closure. */ }
			};
			const dispose = () => {
				for (const file of ['schema.json', 'model-observation.jsonl', 'final.json']) {
					try { fs.unlinkSync(path.join(scratch, file)); } catch {}
				}
				try { fs.rmdirSync(scratch); } catch {}
				if (relayRoot) { try { fs.rmdirSync(relayRoot); } catch {} }
				try { group.removeEmpty(); } catch {}
			};
			const stop = () => closing ??= (async () => {
				launch?.cancelGate();
				relays.abort();
				return closeBoundSegment(lease, bridge, group, launch?.exit.then(() => {}));
			})();
			try {
				recordIdentity({ bootId, device, inode, group: name });
				fs.mkdirSync(scratch, { mode: 0o700 });
				relayRoot = fs.mkdtempSync(path.join(pins.artifactRoot, 'r-'));
				request.signal.throwIfAborted();
				const tool = await untilAbort(bridge.connect(lease, maxBridgeCalls, request.signal), request.signal);
				if (taskSegmentEndpointDigest(tool.url) !== lease.endpointIdentity || tool.token === apiKey || !/^[\x21-\x7e]{1,2048}$/.test(tool.token)) {
					throw new Error('Unbound bridge endpoint or token');
				}
				const relaySignal = AbortSignal.any([relays.signal, request.signal]);
				const bridgeSocket = path.join(relayRoot, 'mcp.sock');
				await startPilotTaskBridgeRelay(bridgeSocket, tool.url, relaySignal);
				const proxy = await startPilotConnectRelay({
					stateDir: relayRoot, signal: relaySignal, maxTunnels: 128, idleTimeoutMs: 30_000,
					dial,
				});
				const sandbox = buildTaskSandbox({ ...pins, bridgeUrl: tool.url, bridgeSocket, proxySocket: proxy.socketPath });
				const adapter = new CodexSegmentAdapter({
					model,
					supervisor: {
						launch(invocation, signal): CodexProcess | 'proven-not-launched' {
							if (signal.aborted) return 'proven-not-launched';
							const schemaPath = path.join(scratch, 'schema.json');
							const finalOutputPath = path.join(scratch, 'final.json');
							observationFile = path.join(scratch, 'model-observation.jsonl');
							fs.writeFileSync(schemaPath, JSON.stringify(invocation.schema), { flag: 'wx', mode: 0o600 });
							const fd = fs.openSync(observationFile, 'wx', 0o600);
							try { privateObservation = fs.fstatSync(fd, { bigint: true }); } finally { fs.closeSync(fd); }
							const command = sandbox(invocation.argv({ schemaPath, finalOutputPath }), scratch, observationFile);
							const joinFd = group.openJoinFile();
							try {
								launch = launchGatedPilotProcess({
									command: { ...command, env: { CODEX_API_KEY: apiKey, AGENT_SDLC_BRIDGE_TOKEN: tool.token } },
									cwd: scratch, stdin: invocation.stdin, joinFd, signal,
									recordJoinedProcess: (pid) => {
										group.readJoinedProcess(pid);
										authorizeDispatch();
										checkpoint = setInterval(saveObservation, 250);
										checkpoint.unref();
									},
								});
							} finally { fs.closeSync(joinFd); }
							const running = launch;
							return {
								stdout: running.stdout,
								exit: running.exit.then(async code => ({ outcome: code === 0 ? 'clean' : 'transport', quiescent: Boolean(await stop()) })),
								async *readFinalOutput() {
									if (!await stop()) throw new Error('Codex candidate is not fenced');
									yield readPrivateArtifact(finalOutputPath, 65_536);
								},
							};
						},
						async stop() { return await stop() ? 'quiescent' : 'unverified'; },
					},
				});
				const result = await adapter.execute(request);
				const closure = await stop();
				let observation: SegmentObservation | null | undefined;
				if (closure) {
					try { observation = readObservation(); } catch { observation = null; }
				}
				if (observation?.model && result.status === 'failed' && result.outcome === 'cancelled') observation.modelCoverage = 'partial';
				return { result, closure, observation, dispose };
			} catch {
				return { closure: await stop(), dispose };
			} finally {
				clearInterval(checkpoint);
			}
		},
		async recover(lease, bridge, identity) {
			let group: PilotCgroup | undefined;
			if (identity) {
				const { group: cgroupPath, ...rest } = identity;
				try { group = openPilotCgroup(pins.delegatedRoot, { kind: 'cli-segment', cgroupPath, ...rest }); } catch {}
			}
			return closeBoundSegment(lease, bridge, group, undefined, identity === undefined);
		},
	};
}

export function inspectCodexInstallation(configuration: CodexRuntimeConfiguration) {
	const runtime = createCodexRuntime(configuration);
	const measurement = runtime.assess();
	runtime.verifyIsolation?.();
	return measurement;
}
