import { RequestError, type PlayerState, type View } from './world.ts';

type Hooks = {
  avatar: (playerId: string) => void;
  state: (current: PlayerState, view: View) => void;
  status: (connected: boolean) => void;
  ended: () => void;
};
type Pending = {
  resolve: (result: any) => void;
  reject: (error: RequestError) => void;
  timer: ReturnType<typeof setTimeout>;
  mutation: boolean;
};

export class WorldConnection {
  private url: string;
  private hooks: Hooks;
  private socket!: WebSocket;
  private ready = false;
  private disposed = false;
  private retry?: ReturnType<typeof setTimeout>;
  private pending = new Map<string, Pending>();

  constructor(url: string, hooks: Hooks) {
    this.url = url;
    this.hooks = hooks;
    this.connect();
  }
  private connect() {
    if (this.disposed) return;
    const socket = new WebSocket(this.url);
    this.socket = socket;
    socket.addEventListener('message', (event) => {
      if (this.disposed) return;
      try {
        const message = JSON.parse(String(event.data));
        if (message.type === 'state') {
          this.hooks.state(message.current, message.view);
          if (!this.ready) {
            const ids = new Set<string>([message.current.player.id]);
            for (const tile of message.view.tiles) if (tile.player) ids.add(tile.player.id);
            for (const id of ids) this.hooks.avatar(id);
          }
          this.ready = true;
          this.hooks.status(true);
        } else if (message.type === 'avatar') {
          this.hooks.avatar(message.playerId);
        } else if (message.type === 'result') {
          const pending = this.pending.get(message.id);
          if (!pending) return;
          this.pending.delete(message.id);
          clearTimeout(pending.timer);
          if (message.error)
            pending.reject(new RequestError(message.status, message.error, message.uncertain));
          else pending.resolve(message.result);
        }
      } catch {
        socket.close(1008, 'Invalid response');
      }
    });
    socket.addEventListener('error', () => {});
    socket.addEventListener('close', (event) => {
      if (this.disposed) return;
      this.disconnect();
      if (event.code === 4001) {
        this.disposed = true;
        this.hooks.ended();
      }
      if (!this.disposed) this.retry = setTimeout(() => this.connect(), 1000);
    });
  }
  private disconnect() {
    this.ready = false;
    this.hooks.status(false);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new RequestError(503, 'connection_failed', pending.mutation));
    }
    this.pending.clear();
  }
  command<T>(command: string, body: unknown): Promise<T> {
    if (!this.ready || this.socket.readyState !== WebSocket.OPEN)
      return Promise.reject(new RequestError(503, 'connection_failed'));
    const id = crypto.randomUUID();
    const mutation = command !== 'documents/read';
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.ready = false;
        this.hooks.status(false);
        reject(new RequestError(503, 'connection_failed', mutation));
        this.socket.close(4000, 'Command timeout');
      }, 15_000);
      this.pending.set(id, { resolve, reject, timer, mutation });
      try {
        this.socket.send(JSON.stringify({ id, command, body }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new RequestError(503, 'connection_failed', mutation));
        this.socket.close();
      }
    });
  }
  close() {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.retry);
    this.disconnect();
    this.socket.close();
  }
}
