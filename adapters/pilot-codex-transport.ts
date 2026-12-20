import { createConnection, type Socket } from 'node:net';
import type { PilotScopeLedger } from '../ledger/ledger-pilot.ts';
import { digest } from '../ledger/ledger-pilot-records.ts';
import { preparePilotLaunch } from '../governor/pilot-launch-supervisor.ts';
import { startPilotConnectRelay } from './pilot-connect-relay.ts';
import { buildSmokeSandbox } from './pilot-smoke-sandbox.ts';
import { buildTaskSandbox } from './pilot-task-sandbox.ts';

type LaunchOptions = Parameters<typeof preparePilotLaunch>[0];
type BridgeToken = { readonly bridgeToken: string };
type Purpose = 'fixture' | 'live-smoke' | 'live-task';
type Options = {
	readonly ledger: PilotScopeLedger;
	readonly scopeId: string;
	readonly attemptId: string;
	readonly stateDir: string;
	readonly signal: AbortSignal;
	readonly maxTunnels: number;
	readonly idleTimeoutMs: number;
	readonly env?: NodeJS.ProcessEnv;
	/** Offline harness seam. A live launcher uses the fixed vendor dialer, never a request-supplied transport. */
	readonly dialFixture?: (host: 'api.openai.com', port: 443) => Socket;
};

/** Internal to pilot launch; not registered with live routing. */
export function prepareAdmittedCodexTransport(options: Options) {
	return prepareTransport(options, 'fixture');
}

/** Fixed production destination; does not expose the bridge or a dialer override. */
export async function prepareLiveSmokeCodexTransport(options: Omit<Options, 'dialFixture'>) {
	const { prepareSmokeLaunch, close } = await prepareTransport({ ...options, dialFixture: undefined }, 'live-smoke');
	return { prepareSmokeLaunch, close };
}

/** For the separately authorized task owner; never accepts a dialer or a sandbox override. */
export async function prepareLiveTaskCodexTransport(options: Omit<Options, 'dialFixture'>) {
	const { prepareTaskLaunch, close } = await prepareTransport({ ...options, dialFixture: undefined }, 'live-task');
	return { prepareTaskLaunch, close };
}

async function prepareTransport({
	ledger, scopeId, attemptId, stateDir, signal, maxTunnels, idleTimeoutMs,
	env = process.env, dialFixture,
}: Options, purpose: Purpose) {
	const candidateKey = env.CODEX_API_KEY;
	if (typeof candidateKey !== 'string' || !/^[\x21-\x7e]{8,4096}$/u.test(candidateKey)) {
		throw new Error('Dedicated Codex API credential is missing or invalid');
	}
	const key = candidateKey;
	const scope = ledger.inspect(scopeId);
	const readAttempt = () => ledger.inspect(scopeId).attempts.find(row => row.attemptId === attemptId);
	const prepared = scope.attempts.find(row => row.attemptId === attemptId);
	if (!prepared || prepared.request.mode !== 'cli-segment' || prepared.launch || prepared.usage ||
		(purpose === 'live-smoke' && (prepared.request.phase !== 'smoke' || !scope.registration.smokePolicyFileSha256)) ||
		(purpose === 'live-task' && (prepared.request.phase !== 'implementation' || scope.registration.smokeOperations !== undefined)) ||
		prepared.recoveryStarted || prepared.quiescenceHash || prepared.request.deadlineAtMs <= Date.now()) {
		throw new Error('Codex transport requires an unlaunched pilot reservation');
	}
	const deadline = prepared.request.deadlineAtMs;
	const remaining = Math.min(deadline - Date.now(), 2_147_483_647);
	const combined = AbortSignal.any([signal, remaining > 0 ? AbortSignal.timeout(remaining) : AbortSignal.abort()]);
	const relay = await startPilotConnectRelay({
		stateDir, signal: combined, maxTunnels, idleTimeoutMs,
		dial(host, port) {
			const launch = readAttempt();
			if (combined.aborted || deadline <= Date.now() || launch?.launch?.kind !== 'cli-segment' ||
				!launch.process || launch.recoveryStarted || launch.quiescenceHash) {
				throw new Error('Codex egress requires the active journaled process');
			}
			return dialFixture ? dialFixture(host, port) : createConnection({ host, port });
		},
	});

	let used = false;
	async function prepare({ sandboxCommand, fenceBridge, ...options }: LaunchOptions, bridgeToken?: string) {
		if (used) throw new Error('Codex transport was already prepared');
		used = true;
		try {
			const smoke = prepared?.request.phase === 'smoke';
			if (combined.aborted || (bridgeToken === undefined
				? !smoke || !scope.registration.smokeOperations || (!dialFixture && purpose !== 'live-smoke')
				: smoke || !/^[a-zA-Z0-9_-]{43}$/u.test(bridgeToken) || bridgeToken === key)) {
				throw new Error('Codex transport is not available for launch');
			}
			return preparePilotLaunch({
				...options,
				fenceBridge: async signal => {
					const [proof] = await Promise.all([Promise.resolve().then(() => fenceBridge(signal)), relay.close()]);
					return proof;
				},
				sandboxCommand(args, scratch, modelObservationPath) {
					const command = sandboxCommand(args, scratch, modelObservationPath);
					const separator = command.args.indexOf('--');
					const flags = command.args.slice(0, Math.max(separator, 0));
					const overridesCredential = flags.some((arg, index) =>
						(arg === '--setenv' || arg === '--unsetenv') &&
						['CODEX_API_KEY', 'AGENT_SDLC_BRIDGE_TOKEN'].includes(flags[index + 1] ?? ''));
					if (command.executable !== '/usr/bin/bwrap' || !flags.includes('--unshare-all') ||
						flags.includes('--share-net') || flags.includes('--clearenv') || overridesCredential ||
						Object.keys(command.env).length !== 0 ||
						command.args.some(arg => arg.includes(key) || (bridgeToken !== undefined && arg.includes(bridgeToken)))) {
						throw new Error('Invalid Codex sandbox credential boundary');
					}
					return { ...command, env: { CODEX_API_KEY: key, ...(bridgeToken === undefined ? {} : { AGENT_SDLC_BRIDGE_TOKEN: bridgeToken }) } };
				},
			});
		} catch (error) {
			await relay.close();
			throw error;
		}
	}
	return {
		socketPath: relay.socketPath,
		close: relay.close,
		prepareLaunch({ bridgeToken, ...options }: LaunchOptions & BridgeToken) {
			return prepare(options, bridgeToken ?? '');
		},
		async prepareTaskLaunch(
			{ bridgeToken, delegatedRoot, artifactRoot, cleanupTimeoutMs, fenceBridge }:
				Omit<LaunchOptions, 'collectModelObservation' | 'sandboxCommand'> & BridgeToken,
			files: Omit<Parameters<typeof buildTaskSandbox>[0], 'proxySocket'>,
		) {
			let sandboxCommand;
			try {
				if (prepared?.request.phase !== 'implementation') throw new TypeError('Expected an implementation reservation');
				sandboxCommand = buildTaskSandbox({ ...files, proxySocket: relay.socketPath });
			} catch (error) {
				await relay.close();
				throw error;
			}
			return prepare({ delegatedRoot, artifactRoot, cleanupTimeoutMs, fenceBridge, sandboxCommand, collectModelObservation: true },
				bridgeToken ?? '');
		},
		async prepareSmokeLaunch(
			options: Omit<LaunchOptions, 'fenceBridge' | 'collectModelObservation' | 'sandboxCommand'>,
			files: Omit<Parameters<typeof buildSmokeSandbox>[0], 'socketPath'>,
		) {
			let sandboxCommand;
			try {
				sandboxCommand = buildSmokeSandbox({ ...files, socketPath: relay.socketPath });
			} catch (error) {
				await relay.close();
				throw error;
			}
			return prepare({
				...options, sandboxCommand, collectModelObservation: true,
				fenceBridge: async () => digest({ kind: 'smoke-no-bridge', scopeId, attemptId }),
			});
		},
	};
}
