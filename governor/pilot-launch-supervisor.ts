import fs from 'node:fs';
import path from 'node:path';
import type { CodexInvocation, CodexProcess } from '../adapters/codex-segment.ts';
import { digest, type PilotProcessIdentity } from '../ledger/ledger-pilot-records.ts';
import type { PilotScopeLedger } from '../ledger/ledger-pilot.ts';
import { createPilotCgroup, openPilotCgroup, recoverPilotCgroup, validCleanupTimeout, type FenceBridge } from './pilot-cgroup.ts';
import { launchGatedPilotProcess, type PilotSandboxCommand } from './pilot-process-gate.ts';
import type { PreparedCodexLaunch } from './pilot-codex.ts';
import { MAX_MODEL_OBSERVATION_BYTES } from './pilot-model-observation.ts';

interface PilotSupervisorOptions {
	readonly delegatedRoot: string;
	readonly artifactRoot: string;
	readonly fenceBridge: FenceBridge;
	readonly cleanupTimeoutMs: number;
	/**
	 * Comes from the qualified isolation layer, never a request. Its executable
	 * must enforce the profile's filesystem, network, tool and credential boundary.
	 */
	readonly collectModelObservation?: true;
	readonly sandboxCommand: (args: readonly string[], scratch: string, modelObservationPath?: string) => PilotSandboxCommand;
}

async function* readArtifact(file: string): AsyncGenerator<Uint8Array> {
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65_536) throw new Error('Invalid pilot final artifact');
		const bytes = Buffer.alloc(65_537);
		const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
		yield bytes.subarray(0, length);
	} finally {
		fs.closeSync(fd);
	}
}

function validateArtifactRoot(artifactRoot: string): void {
	if (!path.isAbsolute(artifactRoot) || fs.realpathSync(artifactRoot) !== artifactRoot) {
		throw new TypeError('Pilot artifacts require a canonical private root');
	}
	const root = fs.statSync(artifactRoot);
	if (!root.isDirectory() || root.uid !== process.getuid?.() || (root.mode & 0o077) !== 0) {
		throw new TypeError('Invalid pilot artifact root');
	}
}

function discard(work: () => void): void {
	try {
		work();
	} catch {
		// Best effort only; verified lifecycle and accounting do not depend on deletion.
	}
}

/** Not registered with live routing. Requires independently qualified sandbox configuration. */
export function preparePilotLaunch(options: PilotSupervisorOptions): PreparedCodexLaunch {
	const { artifactRoot, delegatedRoot, cleanupTimeoutMs, fenceBridge, sandboxCommand } = options;
	validateArtifactRoot(artifactRoot);
	if (!validCleanupTimeout(cleanupTimeoutMs)) throw new TypeError('Invalid pilot cleanup timeout');
	const cgroup = createPilotCgroup(delegatedRoot);
	const scratch = path.join(artifactRoot, cgroup.identity.cgroupPath);
	try {
		fs.mkdirSync(scratch, { mode: 0o700 });
	} catch (error) {
		discard(() => cgroup.removeEmpty());
		throw error;
	}
	const schemaPath = path.join(scratch, 'schema.json');
	const finalOutputPath = path.join(scratch, 'final.json');
	const modelObservationPath = options.collectModelObservation ? path.join(scratch, 'model-observation.jsonl') : undefined;
	let observationFile: Readonly<{ dev: bigint; ino: bigint }> | undefined;
	let running: ReturnType<typeof launchGatedPilotProcess> | undefined;
	let used = false;
	let closed = false;
	let proof: string | undefined;
	let cleaning: Promise<string | undefined> | undefined;
	const cleanup = () => {
		closed = true;
		running?.cancelGate();
		if (proof) return Promise.resolve(proof);
		cleaning ??= recoverPilotCgroup({
			cgroup, fenceBridge, timeoutMs: cleanupTimeoutMs,
			helperExited: running?.exit.then(() => {}),
		}).then((evidence) => {
			proof = evidence;
			cleaning = undefined;
			return evidence;
		});
		return cleaning;
	};
	return {
		identity: cgroup.identity,
		launch(invocation: CodexInvocation, signal: AbortSignal, recordProcess: (process: PilotProcessIdentity) => void): CodexProcess | 'proven-not-launched' {
			if (used || closed) throw new Error('Pilot launch already used or fenced');
			used = true;
			if (signal.aborted) return 'proven-not-launched';
			fs.writeFileSync(schemaPath, JSON.stringify(invocation.schema), { flag: 'wx', mode: 0o600 });
			if (modelObservationPath) {
				const fd = fs.openSync(modelObservationPath, 'wx', 0o600);
				try {
					observationFile = fs.fstatSync(fd, { bigint: true });
				} finally {
					fs.closeSync(fd);
				}
			}
			const command = sandboxCommand(invocation.argv({ schemaPath, finalOutputPath }), scratch, modelObservationPath);
			const joinFd = cgroup.openJoinFile();
			try {
				running = launchGatedPilotProcess({
					command, cwd: scratch, stdin: invocation.stdin, joinFd, signal,
					recordJoinedProcess: (pid) => recordProcess(cgroup.readJoinedProcess(pid)),
				});
			} finally {
				fs.closeSync(joinFd);
			}
			return {
				stdout: running.stdout,
				exit: running.exit.then(async (code) => ({
					outcome: code === 0 ? 'clean' : 'transport',
					quiescent: Boolean(await cleanup()),
				})),
				readFinalOutput() {
					if (!proof) throw new Error('Pilot output is not fenced');
					return readArtifact(finalOutputPath);
				},
			};
		},
		async stop() {
			return await cleanup() ? 'quiescent' : 'unverified';
		},
		async quiescenceEvidence() {
			return cleanup();
		},
		readModelObservation() {
			if (!proof || !modelObservationPath || !observationFile) return;
			const fd = fs.openSync(modelObservationPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
			try {
				const stat = fs.fstatSync(fd, { bigint: true });
				if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(MAX_MODEL_OBSERVATION_BYTES) ||
					stat.dev !== observationFile.dev || stat.ino !== observationFile.ino) return;
				const bytes = Buffer.alloc(Number(stat.size));
				if (fs.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length) return bytes;
			} finally {
				fs.closeSync(fd);
			}
		},
		dispose() {
			if (running && !proof) throw new Error('Pilot process is not fenced');
			closed = true;
			discard(() => cgroup.removeEmpty());
			discard(() => fs.rmSync(scratch, { recursive: true, force: true }));
		},
	};
}

/** Internal operator seam; authorize and fence the exact scope/attempt, never a caller-supplied PID or cgroup. */
export async function recoverPilotLaunch({
	ledger, scopeId, attemptId, delegatedRoot, artifactRoot, cleanupTimeoutMs, authorize, fenceBridge,
}: Omit<PilotSupervisorOptions, 'sandboxCommand' | 'fenceBridge'> & {
	ledger: PilotScopeLedger;
	scopeId: string;
	attemptId: string;
	authorize(scopeId: string, attemptId: string): Promise<boolean>;
	fenceBridge(scopeId: string, attemptId: string, signal: AbortSignal): ReturnType<FenceBridge>;
}): Promise<'quiescent' | 'held'> {
	if (await authorize(scopeId, attemptId) !== true) throw new Error('Pilot recovery is not authorized');
	validateArtifactRoot(artifactRoot);
	if (!validCleanupTimeout(cleanupTimeoutMs)) throw new TypeError('Invalid pilot cleanup timeout');
	const { identity, quiescenceHash } = ledger.beginCliRecovery(scopeId, attemptId);
	if (quiescenceHash) return 'quiescent';
	let cgroup;
	try {
		cgroup = openPilotCgroup(delegatedRoot, identity);
	} catch {
		// Still fence the bridge, but never signal an unverifiable cgroup.
	}
	const proof = await recoverPilotCgroup({
		cgroup, fenceBridge: (signal) => fenceBridge(scopeId, attemptId, signal), timeoutMs: cleanupTimeoutMs,
	});
	if (!proof || !cgroup) return 'held';
	ledger.recordQuiescence(scopeId, attemptId, digest(identity), proof);
	discard(() => cgroup.removeEmpty());
	discard(() => fs.rmSync(path.join(artifactRoot, identity.cgroupPath), { recursive: true, force: true }));
	return 'quiescent';
}
