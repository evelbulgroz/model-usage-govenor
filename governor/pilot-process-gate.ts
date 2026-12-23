import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';

const JOIN_THEN_EXEC = `
	const fs = require('node:fs');
	fs.writeSync(3, '0');
	fs.closeSync(3);
	fs.writeSync(4, '1');
	fs.closeSync(4);
	const authorization = fs.readFileSync(5, 'utf8');
	fs.closeSync(5);
	if (!authorization) process.exit(1);
	const { executable, args, env } = JSON.parse(authorization);
	process.execve(executable, [executable, ...args], env);
`;

export interface PilotSandboxCommand {
	readonly executable: string;
	readonly args: readonly string[];
	readonly env: Readonly<Record<string, string>>;
}

/**
 * The bootstrap starts without credentials. It can execute its target only after
 * joining the designated cgroup and receiving the parent's journal acknowledgement.
 */
export function launchGatedPilotProcess({
	command, cwd, stdin, joinFd, signal, recordJoinedProcess,
}: {
	command: PilotSandboxCommand;
	cwd: string;
	stdin: string;
	joinFd: number;
	signal: AbortSignal;
	recordJoinedProcess: (pid: number) => void;
}) {
	if (!path.isAbsolute(command.executable) || typeof process.execve !== 'function') {
		throw new TypeError('Pilot requires execve and an absolute sandbox executable');
	}
	const payload = JSON.stringify(command);
	if (Buffer.byteLength(payload) > 65_536) throw new RangeError('Pilot launch configuration is too large');
	const child = spawn(process.execPath, ['--eval', JOIN_THEN_EXEC], {
		cwd, env: {}, stdio: ['pipe', 'pipe', 'ignore', joinFd, 'pipe', 'pipe'],
	});
	const exit = new Promise<number | null>((resolve) => {
		child.once('error', () => resolve(null));
		child.once('exit', (code) => resolve(code));
	});
	const channels: readonly (Readable | Writable | null | undefined)[] = child.stdio;
	const ready = channels[4];
	const gate = channels[5];
	if (!(ready instanceof Readable) || !(gate instanceof Writable) || !child.stdin || !child.stdout) {
		if (gate instanceof Writable) gate.destroy();
		throw new Error('Pilot launch gate unavailable');
	}
	const input = child.stdin;
	let closed = false;
	const cancelGate = () => {
		closed = true;
		gate.destroy();
		input.destroy();
	};
	if (signal.aborted) cancelGate();
	signal.addEventListener('abort', cancelGate, { once: true });
	void exit.then(() => signal.removeEventListener('abort', cancelGate));
	gate.on('error', cancelGate);
	input.on('error', cancelGate);
	ready.on('error', cancelGate);
	ready.once('end', () => {
		if (!closed && !gate.writableEnded) cancelGate();
	});
	ready.once('data', (data: Buffer) => {
		if (closed || signal.aborted || data.toString('ascii') !== '1' || child.pid === undefined) {
			cancelGate();
			return;
		}
		try {
			recordJoinedProcess(child.pid);
			// A synchronous journaling failure must never release the launch gate.
			if (closed || signal.aborted) cancelGate();
			else {
				gate.end(payload);
				input.end(stdin);
			}
		} catch {
			cancelGate();
		}
	});
	return { stdout: child.stdout, exit, cancelGate };
}
