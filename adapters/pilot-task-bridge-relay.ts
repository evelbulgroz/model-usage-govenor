import { once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';

export async function startPilotTaskBridgeRelay(socketPath: string, bridgeUrl: string, signal: AbortSignal) {
	const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/mcp$/.exec(bridgeUrl)?.[1];
	if (!port || Number(port) > 65535) throw new TypeError('Live task bridge must use its local MCP endpoint');
	signal.throwIfAborted();
	const sockets = new Set<Socket>();
	const server = createServer(client => {
		if (signal.aborted) { client.destroy(); return; }
		const peer = createConnection({ port: Number(port), host: '127.0.0.1' });
		for (const [left, right] of [[client, peer], [peer, client]]) {
			sockets.add(left);
			left.on('error', () => right.destroy());
			left.once('close', () => { sockets.delete(left); right.destroy(); });
			left.pipe(right);
		}
	});
	server.listen(socketPath);
	await once(server, 'listening');
	let closed: Promise<void> | undefined;
	const close = () => closed ??= new Promise<void>(resolve => {
		signal.removeEventListener('abort', abort);
		server.close(() => resolve());
		for (const socket of sockets) socket.destroy();
	});
	const abort = () => { void close(); };
	signal.addEventListener('abort', abort, { once: true });
	if (signal.aborted) await close();
	return { close };
}
