import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CodexSegmentRequest } from '../adapters/codex-segment.ts';
import { prepareLiveTaskCodexTransport } from '../adapters/pilot-codex-transport.ts';
import { PILOT_TASK_ROUTES, pilotTaskApiAdapters, pilotTaskApiRoutes, readPilotTaskCredentials } from '../adapters/pilot-task-api.ts';
import { startPilotTaskBridgeRelay } from '../adapters/pilot-task-bridge-relay.ts';
import { taskSandboxConfigHash } from '../adapters/pilot-task-sandbox.ts';
import { ModelUsageLedger } from '../ledger/ledger.ts';
import { digest, hash, type PilotRegistration } from '../ledger/ledger-pilot-records.ts';
import { validateOperationRequest } from '../policy/operation-request.ts';
import { loadPolicy } from '../policy/policy.ts';
import { assessReservation, executeOperation } from './governor.ts';
import { createPilotCgroup } from './pilot-cgroup.ts';
import { estimatePilotCodexTurn } from './pilot-codex-pricing.ts';
import { codexPilotInputHash, executePilotCodex } from './pilot-codex.ts';
import { trackPilotTaskAccounts } from './pilot-task-account.ts';

const caPath = '/etc/ssl/certs/ca-certificates.crt';
const bubblewrap = '/usr/bin/bwrap';
const maxTunnels = 24;
const idleTimeoutMs = 15_000;
const cleanupTimeoutMs = 3000;
const version = '0.178.0';
export const PILOT_TASK_OWNER_VERSION = '1.0.0';

type Bridge = { url: string; token: string; fence(): Promise<string>; close(): Promise<void> };
type Pins = {
	policyFileSha256: string;
	effectivePolicyHash: string;
	codexExecutableSha256: string;
	codexCompanionSha256: string;
	codexLaunchConfigHash: string;
	codexVersion: string;
};

function bytesHash(bytes: Buffer) {
	return createHash('sha256').update(bytes).digest('hex');
}

async function executableHash(file: string) {
	const fd = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const stat = await fd.stat();
		if (!stat.isFile() || !stat.size || !(stat.mode & 0o111)) throw new TypeError('Expected a pinned regular task executable');
		const hash = createHash('sha256');
		for await (const chunk of fd.createReadStream({ autoClose: false })) hash.update(chunk);
		return hash.digest('hex');
	} finally {
		await fd.close();
	}
}

function scopedHost() {
	const cgroup = /^0::(\/[^\n]+\/agent-sdlc-task-[a-z0-9-]+\.service)\n?$/u.exec(fs.readFileSync('/proc/self/cgroup', 'utf8'))?.[1];
	if (process.getuid?.() === 0 || !cgroup) throw new Error('Live task launch requires a dedicated delegated agent-sdlc-task-* user service');
	const delegatedRoot = path.join('/sys/fs/cgroup', cgroup);
	createPilotCgroup(delegatedRoot).removeEmpty();
	return delegatedRoot;
}

function requireTaskMembers(registration: PilotRegistration) {
	const { implementation, codex, qa } = PILOT_TASK_ROUTES;
	const rows = registration.members;
	const matches = (pin: { routeId: string; profile: string }, phase: string, mode: string) =>
		rows.filter(row => row.phase === phase && row.mode === mode && row.routeId === pin.routeId && row.profile === pin.profile);
	const apiRow = matches(implementation, 'implementation', 'api-call')[0];
	const codexRow = matches(codex, 'implementation', 'cli-segment')[0];
	const qaRuns = matches(qa, 'qa', 'api-call').map(row => row.runId);
	if (registration.smokeOperations || !registration.deadlineAtMs || registration.phaseCeilings?.length !== 4 ||
		rows.length !== 4 || !apiRow || !codexRow ||
		apiRow.runId === codexRow.runId || !qaRuns.includes(apiRow.runId) || !qaRuns.includes(codexRow.runId)) {
		throw new TypeError('Live task owner requires exactly two implementation members and independent QA for each');
	}
	return codexRow;
}

export function bindPilotTaskApiRequest(input: unknown, registration: PilotRegistration) {
	const request = validateOperationRequest(input);
	const phase = request.attribution?.phase;
	const member = registration.members.find(row => row.mode === 'api-call' && row.runId === request.runId &&
		row.phase === phase && row.profile === request.profile);
	const pin = phase === 'implementation' ? PILOT_TASK_ROUTES.implementation : PILOT_TASK_ROUTES.qa;
	if (!member || (phase !== 'implementation' && phase !== 'qa') || member.routeId !== pin.routeId ||
		(phase === 'qa' && !request.routingConstraints?.excludedVendors?.includes('openai'))) {
		throw new TypeError('Live task API request is not an approved implementation or independent QA operation');
	}
	return { request, routeId: pin.routeId };
}

/** Not a public route. The engine is responsible for authenticating the task grant before registering or binding. */
export function createLiveTaskOwner({ policyPath, binary }: { policyPath: string; binary: string }) {
	if (![policyPath, binary].every(file => path.isAbsolute(file))) throw new TypeError('Live task paths must be absolute');
	const user = os.userInfo();
	const stateRoot = path.join(user.homedir, '.agent-sdlc-pilot-task');
	const companion = path.join(path.dirname(binary), 'codex-code-mode-host');
	const policyOptions = { policyPath, localPolicyPath: null, machineLocalPolicyPath: null };
	const ledger = () => ModelUsageLedger.forPilot({ stateRoot });

	async function measure() {
		const ca = fs.readFileSync(caPath);
		const policyFileSha256 = bytesHash(fs.readFileSync(policyPath));
		const policy = loadPolicy(policyOptions);
		const routes = pilotTaskApiRoutes(policy);
		const [binaryHash, companionHash, ...hostHashes] = await Promise.all(
			[binary, companion, process.execPath, bubblewrap, '/usr/sbin/ip'].map(file => executableHash(
				file === binary || file === companion ? file : fs.realpathSync(file),
			)),
		);
		if (!binaryHash || !companionHash || bytesHash(fs.readFileSync(policyPath)) !== policyFileSha256) {
			throw new TypeError('Task policy or executable inputs changed during measurement');
		}
		const configuration = taskSandboxConfigHash({ binaryHash, companionHash, version, caHash: bytesHash(ca) });
		const pins: Pins = {
			policyFileSha256, effectivePolicyHash: digest(policy), codexExecutableSha256: binaryHash, codexCompanionSha256: companionHash,
			codexLaunchConfigHash: digest({ configuration, hostHashes, stateRoot, maxTunnels, idleTimeoutMs, cleanupTimeoutMs }),
			codexVersion: version,
		};
		return { pins, routes, ca };
	}

	function register(registration: PilotRegistration, { requireFresh }: { requireFresh: true }) {
		requireTaskMembers(registration);
		if (requireFresh !== true || registration.deadlineAtMs === undefined || registration.deadlineAtMs <= Date.now()) {
			throw new TypeError('Live task pair requires a fresh scope and a future deadline');
		}
		try { fs.mkdirSync(stateRoot, { mode: 0o700 }); } catch (error) {
			if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
		}
		const stat = fs.lstatSync(stateRoot);
		if (!stat.isDirectory() || stat.uid !== user.uid || (stat.mode & 0o777) !== 0o700 || fs.realpathSync(stateRoot) !== stateRoot) {
			throw new Error('Live task state directory must be private and operator-owned');
		}
		return ledger().register(registration, { requireFresh });
	}

	async function bind({ scopeId, registrationHash, pins }: { scopeId: string; registrationHash: string; pins: Pins }) {
		const durable = ledger();
		const scope = durable.inspect(scopeId);
		const member = requireTaskMembers(scope.registration);
		const deadlineAtMs = scope.registration.deadlineAtMs;
		if (!deadlineAtMs || deadlineAtMs <= Date.now() ||
			scope.registrationHash !== registrationHash || scope.registration.policyHash !== pins.effectivePolicyHash) {
			throw new TypeError('Live task scope, policy or deadline differs from approval');
		}
		const measured = await measure();
		if (digest(measured.pins) !== digest(pins)) throw new TypeError('Live task runtime pins differ from approval');
		const delegatedRoot = scopedHost();
		const actual = execFileSync(bubblewrap, [
			'--unshare-all', '--die-with-parent', '--new-session',
			'--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
			'--ro-bind', binary, '/codex', '--', '/codex', '--version',
		], { env: {}, encoding: 'utf8', timeout: 5000, maxBuffer: 4096 }).trim();
		if (actual !== `codex-cli ${version}` || deadlineAtMs <= Date.now()) throw new TypeError('Live task runtime version or deadline changed');
		const credentials = readPilotTaskCredentials();
		const accounts = trackPilotTaskAccounts(() => durable.inspect(scopeId).attempts);
		const executeOptions = { stateRoot, ...policyOptions, adapters: pilotTaskApiAdapters(measured.routes, measured.ca, credentials) };
		const forApi = (input: unknown) => {
			const { request, routeId } = bindPilotTaskApiRequest(input, scope.registration);
			return { request, options: { ...executeOptions, pilotApi: { scopeId, registrationHash, routeId } } };
		};
		return {
			readImplementationAccount: accounts.read,
			async executeApi(input: unknown) {
				const { request, options } = forApi(input);
				const result = await executeOperation(request, options);
				if (request.attribution?.phase === 'implementation' && result.status === 'succeeded') {
					accounts.record(request, 'api-authorization-header');
				}
				return result;
			},
			async assessApi(input: unknown) {
				const { request, options } = forApi(input);
				return assessReservation(request, options);
			},
			async executeCodex({
				taskId, segment, candidateBindingHash, estimatedMicrousd, openBridge,
			}: {
				taskId: string;
				segment: Pick<CodexSegmentRequest, 'prompt' | 'structuredOutputSchema'> & { signal: AbortSignal };
				candidateBindingHash: string;
				estimatedMicrousd: number;
				openBridge(attemptId: string, signal: AbortSignal): Promise<Bridge>;
			}) {
				if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(taskId) || !Number.isSafeInteger(estimatedMicrousd) ||
					estimatedMicrousd <= 0 || deadlineAtMs <= Date.now()) throw new TypeError('Invalid live task segment allowance or deadline');
				const signal = AbortSignal.any([segment.signal, AbortSignal.timeout(Math.max(0, Math.min(2_147_483_647, deadlineAtMs - Date.now())))]);
				signal.throwIfAborted();
				const current = await measure();
				if (digest(current.pins) !== digest(pins)) throw new TypeError('Live Codex runtime changed before reservation');
				const model = PILOT_TASK_ROUTES.codex.model;
				const launchConfigHash = pins.codexLaunchConfigHash;
				const request = { ...segment, reasoningEffort: 'low' as const, signal };
				const inputHash = codexPilotInputHash(request, model, hash(candidateBindingHash), launchConfigHash, true);
				const dir = fs.mkdtempSync('/tmp/sdlc-task-');
				const ca = path.join(dir, 'ca.pem');
				const bridgeSocket = path.join(dir, 'mcp.sock');
				let bridge: Bridge | undefined;
				let relay: Awaited<ReturnType<typeof startPilotTaskBridgeRelay>> | undefined;
				let transport: Awaited<ReturnType<typeof prepareLiveTaskCodexTransport>> | undefined;
				try {
					fs.writeFileSync(ca, current.ca, { flag: 'wx', mode: 0o600 });
					const operationId = `pilot-task:${taskId}`;
					const result = await executePilotCodex({
						ledger: durable, scopeId, model, candidateBindingHash, launchConfigHash, requireModelIdentity: true, segment: request,
						admission: { ...member, registrationHash, operationId, inputHash, estimatedMicrousd, deadlineAtMs },
						estimate({ usage }) {
							return estimatePilotCodexTurn(usage, current.routes.apiRoute.pricing);
						},
						async prepare({ attemptId }) {
							const taskBridge = bridge = await openBridge(attemptId, signal);
							const taskRelay = relay = await startPilotTaskBridgeRelay(bridgeSocket, taskBridge.url, signal);
							transport = await prepareLiveTaskCodexTransport({
								ledger: durable, scopeId, attemptId, stateDir: dir, signal, maxTunnels, idleTimeoutMs,
								env: { CODEX_API_KEY: credentials.codexKey },
							});
							return transport.prepareTaskLaunch({
								delegatedRoot, artifactRoot: stateRoot, cleanupTimeoutMs, bridgeToken: taskBridge.token,
								async fenceBridge() {
									try { return await taskBridge.fence(); } finally { await taskRelay.close(); }
								},
							}, { binary, companion, ca, version, bridgeSocket, bridgeUrl: taskBridge.url });
						},
					});
					if (result.status === 'finished' && result.result.status === 'succeeded') {
						accounts.record({ runId: member.runId, operationId }, 'codex-isolated-process-key', result.attemptId);
					}
					return result;
				} finally {
					await Promise.allSettled([transport?.close(), relay?.close(), bridge?.close()]);
					fs.rmSync(ca, { force: true });
					fs.rmdirSync(dir);
				}
			},
		};
	}
	return { stateRoot, measure, register, bind, inspect: (scopeId: string) => ledger().inspect(scopeId) };
}
