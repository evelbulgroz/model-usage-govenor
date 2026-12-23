import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { bindingDigest as digest, digest as validateDigest } from '../policy/implementation-contract.ts';

interface CgroupIdentity {
	kind: 'cli-segment';
	cgroupPath: string;
	bootId: string;
	device: string;
	inode: string;
}
interface PilotProcessIdentity { pid: number; startTicks: string }
const CGROUP2_MAGIC = 0x63677270;
const LEAF = /^governor-codex-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const BOOT_ID = '/proc/sys/kernel/random/boot_id';

export interface PilotCgroup {
	readonly identity: CgroupIdentity;
	openJoinFile(): number;
	readJoinedProcess(pid: number): PilotProcessIdentity;
	terminate(): void;
	isEmpty(): boolean;
	removeEmpty(): void;
}

function heldDirectory<T>(root: string, identity: CgroupIdentity, use: (base: string) => T): T {
	if (!LEAF.test(identity.cgroupPath) || fs.readFileSync(BOOT_ID, 'utf8').trim() !== identity.bootId) {
		throw new Error('Pilot cgroup is not from this boot or delegated root');
	}
	const fd = fs.openSync(path.join(root, identity.cgroupPath), fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
	try {
		const stat = fs.fstatSync(fd, { bigint: true });
		const anchored = `/proc/self/fd/${fd}`;
		if (stat.dev.toString() !== identity.device || stat.ino.toString() !== identity.inode ||
			fs.statfsSync(anchored).type !== CGROUP2_MAGIC) {
			throw new Error('Pilot cgroup identity changed');
		}
		return use(anchored);
	} finally {
		fs.closeSync(fd);
	}
}

export function validateSegmentCgroupRoot(root: string): void {
	if (process.platform !== 'linux' || !path.isAbsolute(root) || fs.realpathSync(root) !== root ||
		fs.statfsSync(root).type !== CGROUP2_MAGIC) {
		throw new Error('Pilot requires a canonical delegated cgroup v2 root');
	}
}

export function openPilotCgroup(root: string, identity: CgroupIdentity): PilotCgroup {
	validateSegmentCgroupRoot(root);
	identity = Object.freeze({ ...identity });
	const use = <T>(callback: (base: string) => T) => heldDirectory(root, identity, callback);
	use((base) => {
		fs.accessSync(path.join(base, 'cgroup.kill'), fs.constants.W_OK);
		fs.accessSync(path.join(base, 'cgroup.procs'), fs.constants.W_OK | fs.constants.R_OK);
		fs.accessSync(path.join(base, 'cgroup.events'), fs.constants.R_OK);
	});
	return {
		identity,
		openJoinFile: () => use((base) =>
			fs.openSync(path.join(base, 'cgroup.procs'), fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW)),
		readJoinedProcess: (pid) => use((base) => {
			if (!Number.isSafeInteger(pid) || pid <= 0 ||
				!fs.readFileSync(path.join(base, 'cgroup.procs'), 'utf8').split('\n').includes(String(pid))) {
				throw new Error('Pilot child has not joined its cgroup');
			}
			const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
			// The command name may contain spaces and parentheses; starttime is field 22.
			const startTicks = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19];
			if (!startTicks || !/^\d+$/.test(startTicks)) throw new Error('Pilot process identity unavailable');
			return { pid, startTicks };
		}),
		terminate: () => use((base) => {
			const fd = fs.openSync(path.join(base, 'cgroup.kill'), fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW);
			try {
				fs.writeSync(fd, '1');
			} finally {
				fs.closeSync(fd);
			}
		}),
		isEmpty: () => use((base) => {
			const populated = /^populated ([01])$/m.exec(fs.readFileSync(path.join(base, 'cgroup.events'), 'utf8'));
			if (!populated) throw new Error('Pilot cgroup population unavailable');
			return populated[1] === '0';
		}),
		removeEmpty: () => use(() => fs.rmdirSync(path.join(root, identity.cgroupPath))),
	};
}

export function createPilotCgroup(root: string): PilotCgroup {
	validateSegmentCgroupRoot(root);
	const cgroupPath = `governor-codex-${randomUUID()}`;
	const leaf = path.join(root, cgroupPath);
	fs.mkdirSync(leaf, { mode: 0o700 });
	try {
		const stat = fs.lstatSync(leaf, { bigint: true });
		return openPilotCgroup(root, {
			kind: 'cli-segment', cgroupPath, bootId: fs.readFileSync(BOOT_ID, 'utf8').trim(),
			device: stat.dev.toString(), inode: stat.ino.toString(),
		});
	} catch (error) {
		fs.rmdirSync(leaf);
		throw error;
	}
}

export type FenceBridge = (signal: AbortSignal) => Promise<string | undefined>;

export function validCleanupTimeout(ms: number): boolean {
	return Number.isSafeInteger(ms) && ms > 0 && ms <= 30_000;
}

async function beforeTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T | undefined> {
	const controller = new AbortController();
	try {
		return await Promise.race([work, sleep(timeoutMs, undefined, { signal: controller.signal })]);
	} finally {
		controller.abort();
	}
}

/** Recovery never signals a PID; it only acts on the boot/device/inode-bound cgroup. */
export async function recoverPilotCgroup({
	cgroup, fenceBridge, helperExited = Promise.resolve(), timeoutMs,
}: {
	cgroup: PilotCgroup | undefined;
	fenceBridge: FenceBridge;
	helperExited?: Promise<void>;
	timeoutMs: number;
}): Promise<string | undefined> {
	if (!validCleanupTimeout(timeoutMs)) throw new TypeError('Invalid pilot cleanup timeout');
	let fenceHash: string | undefined;
	try {
		const signal = AbortSignal.timeout(timeoutMs);
		fenceHash = validateDigest(await beforeTimeout(Promise.resolve().then(() => fenceBridge(signal)), timeoutMs), 'bridge fence');
	} catch {
		// Still attempt termination, but cannot release a hold without both proofs.
	}
	if (!cgroup) return undefined;
	try {
		if (!cgroup.isEmpty()) cgroup.terminate();
		if (!fenceHash || !await beforeTimeout(helperExited.then(() => true), timeoutMs)) return undefined;
		const until = Date.now() + timeoutMs;
		do {
			if (cgroup.isEmpty()) {
				return digest({ identity: cgroup.identity, fenceHash, empty: true });
			}
			await sleep(10);
		} while (Date.now() < until);
	} catch {
		// Unverifiable cgroups stay held.
	}
	return undefined;
}
