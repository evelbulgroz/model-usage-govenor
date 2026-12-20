import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CodexSegmentRequest } from '../adapters/codex-segment.ts';
import { prepareLiveSmokeCodexTransport } from '../adapters/pilot-codex-transport.ts';
import { isPilotSmokeApiRoute, readPilotSmokeCredentials, smokeNetwork } from '../adapters/pilot-smoke-https.ts';
import { smokeSandboxConfigHash } from '../adapters/pilot-smoke-sandbox.ts';
import { ModelUsageLedger } from '../ledger/ledger.ts';
import { digest, type PilotRegistration } from '../ledger/ledger-pilot-records.ts';
import { calculatePrice } from '../routing/pricing.ts';
import { executeOperation } from './governor.ts';
import { createPilotCgroup } from './pilot-cgroup.ts';
import { codexPilotInputHash, executePilotCodex } from './pilot-codex.ts';
import { measurePilotSmokeApi } from './pilot-smoke-measurement.ts';
import { inspectPilotSmokeParity } from './pilot-smoke-parity.ts';

const caPath = '/etc/ssl/certs/ca-certificates.crt';
const bubblewrap = '/usr/bin/bwrap';
const maxTunnels = 1;
const idleTimeoutMs = 15_000;
const cleanupTimeoutMs = 3000;
const candidateBindingHash = digest('live smoke only: no product candidate');
type Segment = Pick<CodexSegmentRequest, 'prompt' | 'structuredOutputSchema' | 'reasoningEffort'>;
type ScopeBinding = { scopeId: string; registrationHash: string };
type Attempt = { attemptId: string; runId: string; operationId: string; inputHash: string };

interface Options {
	policyPath: string;
	apiRequest: unknown;
	apiRoute: string;
	model: string;
	version: string;
	binary: string;
	segment: Segment;
}

async function fileHash(file: string) {
	const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size <= 0 || !(stat.mode & 0o111)) throw new TypeError('Expected a regular smoke executable');
		const hash = createHash('sha256');
		for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
		return hash.digest('hex');
	} finally {
		await handle.close();
	}
}

export function createLiveSmokeOwner({ policyPath, apiRequest, apiRoute, model, version, binary, segment }: Options) {
	const companion = path.join(path.dirname(binary), 'codex-code-mode-host');
	const node = fs.realpathSync(process.execPath);
	const user = os.userInfo();
	const stateRoot = path.join(user.homedir, '.agent-sdlc-pilot-smoke');
	const ledgerOptions = { stateRoot, policyPath, localPolicyPath: null, machineLocalPolicyPath: null };
	const runtimeFiles = [binary, companion, node, fs.realpathSync(bubblewrap), fs.realpathSync('/usr/sbin/ip')];
	const durableLedger = () => ModelUsageLedger.forPilot(ledgerOptions);
	const apiInput = structuredClone(apiRequest);
	const codexSegment = structuredClone(segment);

	async function measure() {
		const ca = fs.readFileSync(caPath);
		const [binaryHash, companionHash, ...hostHashes] = await Promise.all(runtimeFiles.map(fileHash));
		if (!binaryHash || !companionHash) throw new TypeError('Missing smoke executable hashes');
		const { route, ...api } = measurePilotSmokeApi(fs.readFileSync(policyPath), apiInput, apiRoute);
		if (route.model !== model || !isPilotSmokeApiRoute(route) ||
			route.reasoning?.effort !== codexSegment.reasoningEffort || route.pricing.status !== 'known') {
			throw new TypeError('Ineligible live smoke route');
		}
		const sandbox = smokeSandboxConfigHash({ binaryHash, companionHash, version, caHash: createHash('sha256').update(ca).digest('hex') });
		const launchConfigHash = digest({ kind: 'live-smoke-v1', sandbox, hostHashes, stateRoot, maxTunnels, idleTimeoutMs, cleanupTimeoutMs });
		return {
			pins: { ...api, launchConfigHash, codexInputHash: codexPilotInputHash(codexSegment, model, candidateBindingHash, launchConfigHash, true) },
			executableSha256: binaryHash, companionSha256: companionHash, route, ca,
		};
	}

	function assertHost() {
		const cgroup = /^0::(\/[^\n]+\/agent-sdlc-smoke-[a-z0-9-]+\.service)\n?$/u.exec(fs.readFileSync('/proc/self/cgroup', 'utf8'))?.[1];
		if (user.uid <= 0 || !cgroup) throw new Error('Run smoke in a non-root dedicated agent-sdlc-smoke-* delegated user service');
		const delegatedRoot = path.join('/sys/fs/cgroup', cgroup);
		const check = createPilotCgroup(delegatedRoot);
		check.removeEmpty();
		const actual = execFileSync(bubblewrap, [
			'--unshare-all', '--die-with-parent', '--new-session',
			'--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
			'--ro-bind', binary, '/codex', '--', '/codex', '--version',
		], { env: {}, encoding: 'utf8', timeout: 5000, maxBuffer: 4096, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
		if (actual !== `codex-cli ${version}`) throw new Error('Sandboxed Codex version does not match its pin');
		return delegatedRoot;
	}

	function activate() {
		const delegatedRoot = assertHost();
		const { apiKey, codexKey } = readPilotSmokeCredentials();
		try { fs.mkdirSync(stateRoot, { mode: 0o700 }); } catch (error) {
			if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
		}
		const state = fs.lstatSync(stateRoot);
		if (!state.isDirectory() || state.uid !== user.uid || (state.mode & 0o777) !== 0o700 || fs.realpathSync(stateRoot) !== stateRoot) {
			throw new Error('Smoke state directory must be private and owned by the operator');
		}
		const ledger = durableLedger();
		return {
			register: (registration: PilotRegistration) => ledger.register(registration),
			inspect(scopeId: string) {
				const { registrationHash, attempts, accounting, blockedByOverrun } = durableLedger().inspect(scopeId);
				return { registrationHash, ...accounting, blockedByOverrun, attempts: attempts.map(({ attemptId, request, modelIdentity }) =>
					({ ...request, attemptId, observedExchanges: modelIdentity?.exchangeCount ?? null })) };
			},
			async executeApi({ scopeId, registrationHash }: ScopeBinding, measured: Awaited<ReturnType<typeof measure>>) {
				const outcome = await executeOperation(apiInput, {
					...ledgerOptions, pilotApi: { scopeId, registrationHash, routeId: apiRoute },
					[smokeNetwork]: { ca: measured.ca, apiKey },
				});
				return outcome.status === 'succeeded';
			},
			async executeCodex({ scopeId, registrationHash }: ScopeBinding, measured: Awaited<ReturnType<typeof measure>>) {
				const scope = ledger.inspect(scopeId);
				const member = scope.registration.members.find(row => row.mode === 'cli-segment');
				const operation = scope.registration.smokeOperations?.[1];
				const deadlineAtMs = scope.registration.deadlineAtMs;
				if (scope.registrationHash !== registrationHash || !operation || !member || !deadlineAtMs) return false;
				const signal = AbortSignal.timeout(Math.max(0, deadlineAtMs - Date.now()));
				const stateDir = fs.mkdtempSync('/tmp/sdlc-smoke-');
				let transport: Awaited<ReturnType<typeof prepareLiveSmokeCodexTransport>> | undefined;
				try {
					const ca = path.join(stateDir, 'ca.pem');
					fs.writeFileSync(ca, measured.ca, { flag: 'wx', mode: 0o600 });
					const outcome = await executePilotCodex({
						ledger, scopeId, model, candidateBindingHash, requireModelIdentity: true,
						launchConfigHash: measured.pins.launchConfigHash, segment: { ...codexSegment, signal },
						admission: { ...member, ...operation, registrationHash, deadlineAtMs },
						estimate({ usage }) {
							const price = calculatePrice({ promptTokens: usage.inputTokens, completionTokens: usage.outputTokens,
								cacheWriteTokens: usage.cacheWriteInputTokens ?? 0,
								promptSizeTokens: usage.inputTokens + (usage.cacheWriteInputTokens ?? 0),
								pricing: measured.route.pricing, hardCostCeiling: true });
							return price.costMicrousd === 'unknown' ? undefined : price.costMicrousd;
						},
						async prepare({ attemptId }) {
							transport = await prepareLiveSmokeCodexTransport({ ledger, scopeId, attemptId, signal,
								stateDir, env: { CODEX_API_KEY: codexKey }, maxTunnels, idleTimeoutMs });
							return transport.prepareSmokeLaunch({ delegatedRoot, artifactRoot: stateRoot, cleanupTimeoutMs },
								{ binary, companion, version, ca });
						},
					});
					return outcome.status === 'finished' && outcome.result.status === 'succeeded';
				} finally {
					await transport?.close();
					fs.rmSync(path.join(stateDir, 'ca.pem'), { force: true });
					fs.rmdirSync(stateDir);
				}
			},
			compare: (binding: ScopeBinding & { api: Attempt; codex: Attempt }) =>
				inspectPilotSmokeParity({ ...binding, ledger: durableLedger() }),
		};
	}
	return { measure, activate, stateRoot };
}
