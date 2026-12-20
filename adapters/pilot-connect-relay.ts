import { mkdtempSync, rmdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';

export const PILOT_CONNECT_VENDOR = Object.freeze({ host: 'api.openai.com', port: 443 } as const);
const vendor = PILOT_CONNECT_VENDOR;
const authority = `${vendor.host}:${vendor.port}`;
const responses = {
	forbidden: '403 Forbidden',
	exhausted: '429 Too Many Requests',
	unavailable: '502 Bad Gateway',
} as const;

interface PilotConnectOptions {
	readonly stateDir: string;
	readonly signal: AbortSignal;
	readonly maxTunnels: number;
	readonly idleTimeoutMs: number;
	/** Trusted transport seam; never derived from CONNECT input. No production dialer is installed here. */
	readonly dial: (host: typeof vendor.host, port: typeof vendor.port) => Socket;
}

export async function startPilotConnectRelay({ stateDir, signal, maxTunnels, idleTimeoutMs, dial }: PilotConnectOptions) {
	if (!path.isAbsolute(stateDir) || !Number.isSafeInteger(maxTunnels) || maxTunnels < 1 ||
		!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1 || idleTimeoutMs > 2_147_483_647 ||
		typeof dial !== 'function') throw new TypeError('Invalid pilot CONNECT relay configuration');
	signal.throwIfAborted();
	const directory = mkdtempSync(path.join(stateDir, 'connect-'));
	const socketPath = path.join(directory, 'proxy.sock');
	const sockets = new Set<Socket>();
	const server = createServer({ headersTimeout: idleTimeoutMs, maxHeaderSize: 4096 }, (_request, response) => {
		response.writeHead(403, { connection: 'close' }).end();
	});
	let admitted = 0;
	let closing: Promise<void> | undefined;

	function track(socket: Socket) {
		sockets.add(socket);
		socket.setTimeout(idleTimeoutMs, () => socket.destroy());
		socket.on('error', () => socket.destroy());
		socket.once('close', () => sockets.delete(socket));
	}

	function close(): Promise<void> {
		if (!closing) {
			closing = new Promise((resolve, reject) => {
				signal.removeEventListener('abort', onAbort);
				server.close(error => {
					try {
						rmdirSync(directory);
						if (error) reject(error);
						else resolve();
					} catch (cleanupError) {
						reject(cleanupError);
					}
				});
				for (const socket of sockets) socket.destroy();
			});
		}
		return closing;
	}
	const onAbort = () => { void close().catch(() => undefined); };
	function deny(socket: Duplex, status: keyof typeof responses) {
		socket.end(`HTTP/1.1 ${responses[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
	}

	server.on('connection', track);
	server.on('clientError', (_error, socket) => socket.destroy());
	server.on('upgrade', (_request, socket) => socket.destroy());
	server.on('connect', (request, downstream, head) => {
		const headers = request.headers;
		if (signal.aborted || request.url !== authority || (headers.host !== undefined && headers.host !== authority) ||
			headers.authorization !== undefined || headers['proxy-authorization'] !== undefined ||
			headers['transfer-encoding'] !== undefined ||
			(headers['content-length'] !== undefined && headers['content-length'] !== '0') || head.length) {
			deny(downstream, 'forbidden');
			return;
		}
		if (admitted >= maxTunnels) {
			deny(downstream, 'exhausted');
			return;
		}
		admitted++;
		downstream.pause();
		let upstream: Socket;
		try {
			upstream = dial(vendor.host, vendor.port);
		} catch {
			deny(downstream, 'unavailable');
			return;
		}
		track(upstream);
		let established = false;
		downstream.once('close', () => upstream.destroy());
		upstream.once('close', () => {
			if (established) downstream.destroy();
			else if (!downstream.destroyed) deny(downstream, 'unavailable');
		});
		const tunnel = () => {
			if (signal.aborted || downstream.destroyed || upstream.destroyed) {
				upstream.destroy();
				return;
			}
			established = true;
			downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
			downstream.pipe(upstream).pipe(downstream);
		};
		if (upstream.connecting) upstream.once('connect', tunnel);
		else if (upstream.readyState === 'open') tunnel();
		else upstream.destroy();
	});

	try {
		await new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(socketPath, () => {
				server.removeListener('error', reject);
				resolve();
			});
		});
	} catch (error) {
		rmdirSync(directory);
		throw error;
	}
	signal.addEventListener('abort', onAbort, { once: true });
	if (signal.aborted) {
		await close();
		signal.throwIfAborted();
	}
	return { socketPath, close };
}
