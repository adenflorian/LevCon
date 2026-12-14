import { randomUUID } from 'node:crypto';
import net from 'node:net';

// Discord's desktop client listens on the first free pipe from discord-ipc-0 to discord-ipc-9.
const PIPE_COUNT = 10;
const COMMAND_TIMEOUT_MS = 10_000;
// AUTHORIZE waits for you to click Authorize in Discord, so it gets much longer.
const AUTHORIZE_TIMEOUT_MS = 120_000;
const FRAME_HEADER_BYTES = 8;

const Opcode = {
	Handshake: 0,
	Frame: 1,
	Close: 2,
	Ping: 3,
	Pong: 4,
} as const;
type Opcode = (typeof Opcode)[keyof typeof Opcode];

export type RpcMessage = {
	cmd: string;
	evt?: string | null;
	nonce?: string | null;
	data?: any;
	args?: any;
};

type PendingCommand = {
	resolve: (data: any) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
};

/** Minimal client for Discord's local RPC protocol over its Windows named pipe. */
export class DiscordRpcClient {
	public onEvent?: (event: string, data: any) => void;
	public onClose?: () => void;

	private socket?: net.Socket;
	private buffer = Buffer.alloc(0);
	private readonly pending = new Map<string, PendingCommand>();
	private readyResolver?: { resolve: () => void; reject: (error: Error) => void };

	public async connect(clientId: string): Promise<void> {
		this.socket = await openFirstPipe();
		this.socket.on('data', chunk => this.receive(chunk));
		this.socket.on('close', () => this.handleClose());
		this.socket.on('error', () => this.handleClose());

		const ready = new Promise<void>((resolve, reject) => {
			this.readyResolver = { resolve, reject };
		});
		this.write(Opcode.Handshake, { v: 1, client_id: clientId });
		await withTimeout(ready, COMMAND_TIMEOUT_MS, 'Discord RPC handshake timed out');
	}

	public close(): void {
		this.socket?.destroy();
	}

	public request<T = any>(cmd: string, args: object = {}, evt?: string): Promise<T> {
		const nonce = randomUUID();
		const timeoutMs = cmd === 'AUTHORIZE' ? AUTHORIZE_TIMEOUT_MS : COMMAND_TIMEOUT_MS;

		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(nonce);
				reject(new Error(`Discord RPC ${cmd} timed out`));
			}, timeoutMs);
			this.pending.set(nonce, { resolve, reject, timer });
			this.write(Opcode.Frame, { cmd, args, evt, nonce });
		});
	}

	public subscribe(evt: string, args: object = {}): Promise<unknown> {
		return this.request('SUBSCRIBE', args, evt);
	}

	public unsubscribe(evt: string, args: object = {}): Promise<unknown> {
		return this.request('UNSUBSCRIBE', args, evt);
	}

	private write(opcode: Opcode, payload: object): void {
		const json = Buffer.from(JSON.stringify(payload), 'utf8');
		const header = Buffer.alloc(FRAME_HEADER_BYTES);
		header.writeInt32LE(opcode, 0);
		header.writeInt32LE(json.length, 4);
		this.socket?.write(Buffer.concat([header, json]));
	}

	private receive(chunk: Buffer): void {
		this.buffer = Buffer.concat([this.buffer, chunk]);

		while (this.buffer.length >= FRAME_HEADER_BYTES) {
			const opcode = this.buffer.readInt32LE(0);
			const length = this.buffer.readInt32LE(4);
			if (this.buffer.length < FRAME_HEADER_BYTES + length) return;

			const body = this.buffer.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + length).toString('utf8');
			this.buffer = this.buffer.subarray(FRAME_HEADER_BYTES + length);
			this.handleFrame(opcode, body);
		}
	}

	private handleFrame(opcode: number, body: string): void {
		const message = JSON.parse(body) as RpcMessage & { code?: number; message?: string };

		if (opcode === Opcode.Ping) {
			this.write(Opcode.Pong, message);
			return;
		}
		if (opcode === Opcode.Close) {
			this.readyResolver?.reject(new Error(message.message ?? 'Discord closed the RPC connection'));
			this.close();
			return;
		}

		const isReady = message.cmd === 'DISPATCH' && message.evt === 'READY';
		if (isReady) {
			this.readyResolver?.resolve();
			this.readyResolver = undefined;
			return;
		}

		const pending = message.nonce ? this.pending.get(message.nonce) : undefined;
		if (pending && message.nonce) {
			this.pending.delete(message.nonce);
			clearTimeout(pending.timer);
			if (message.evt === 'ERROR') {
				pending.reject(new Error(`Discord RPC ${message.cmd} failed: ${message.data?.message ?? 'unknown error'}`));
			} else {
				pending.resolve(message.data);
			}
			return;
		}

		if (message.cmd === 'DISPATCH' && message.evt) {
			this.onEvent?.(message.evt, message.data);
		}
	}

	private handleClose(): void {
		if (!this.socket) return;
		this.socket = undefined;
		this.buffer = Buffer.alloc(0);

		const error = new Error('Discord RPC connection closed');
		this.readyResolver?.reject(error);
		this.readyResolver = undefined;
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.pending.clear();
		this.onClose?.();
	}
}

async function openFirstPipe(): Promise<net.Socket> {
	for (let index = 0; index < PIPE_COUNT; index += 1) {
		const socket = await tryOpenPipe(`\\\\?\\pipe\\discord-ipc-${index}`);
		if (socket) return socket;
	}

	throw new Error('Discord is not running');
}

function tryOpenPipe(pipePath: string): Promise<net.Socket | undefined> {
	return new Promise(resolve => {
		const socket = net.createConnection(pipePath);
		socket.once('connect', () => {
			socket.removeAllListeners('error');
			resolve(socket);
		});
		socket.once('error', () => resolve(undefined));
	});
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
		promise.then(
			value => { clearTimeout(timer); resolve(value); },
			error => { clearTimeout(timer); reject(error); },
		);
	});
}
