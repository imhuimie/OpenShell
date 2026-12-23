import { Channel, invoke } from '@tauri-apps/api/core';
import { FitAddon } from '@xterm/addon-fit';
import { hostKeepalive, readKeepalive, readSetupTimeout, type Keepalive } from './keepalive';
import { SearchAddon } from '@xterm/addon-search';
import { terminalOptions, type Appearance } from './terminal-appearance';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';

export type UpstreamProxy = { kind: 'socks5' | 'http'; host: string; port: number; username?: string };
export type Address = { host: string; port: number; username: string };
type Size = { cols: number; rows: number };
export type Auth =
  | { type: 'password'; password: string }
  | { type: 'privateKey'; key: string; passphrase: string | null };
export type SavedConnection = { type: 'saved'; address: Address & { proxy?: UpstreamProxy }; hostId: string; authMethod: Auth['type']; recordLog: boolean; passphrase?: string; loadAuth: () => Promise<Auth | null> };
export type JumpSession = { sessionId: string; label: string; hops: (Address & { proxy?: UpstreamProxy; sessionId: string; hostId?: string })[] };
export type Connection = (
  | { type: 'manual'; address: Address; recordLog: boolean; loadAuth: () => Promise<Auth> }
  | SavedConnection
) & { jump?: JumpSession };

export type ConnectionStage = 'resolveAddress' | 'connectTcp' | 'openJumpChannel' | 'handshake' | 'authenticate'
  | 'openChannel' | 'requestPty' | 'startShell';

type SessionEvent =
  | { type: 'progress'; stage: ConnectionStage }
  | { type: 'ready' }
  | { type: 'output'; sequence: number; bytes: number[] }
  | { type: 'logWarning'; message: string }
  | { type: 'unknownHost'; fingerprint: string }
  | { type: 'hostKeyChanged'; expected: string; actual: string }
  | { type: 'closed'; code: number | null }
  | { type: 'error'; message: string; retryable: boolean };

export type Status =
  | { type: 'idle' }
  | { type: 'preparing' | 'connecting' | 'closing'; address: Address }
  | { type: 'ready'; address: Address; id: string; keepalive: Keepalive }
  | { type: 'closeFailed'; address: Address; message: string }
  | { type: 'cancelled' | 'disconnected'; address: Address }
  | { type: 'closed'; address: Address; code: number | null }
  | { type: 'error'; address: Address; message: string; retryable?: boolean }
  | { type: 'unknownHost'; address: Address; fingerprint: string }
  | { type: 'hostKeyChanged'; address: Address; expected: string; actual: string };

const INPUT_BATCH_BYTES = 16_384;
const INPUT_CAPACITY = 64 * 1024;
const MAX_DIMENSION = 1000;
const encoder = new TextEncoder();

const sameSize = (a: Size, b: Size) => a.cols === b.cols && a.rows === b.rows;
const messageOf = (error: unknown, fallback: string) =>
  typeof error === 'string' ? error : error instanceof Error ? error.message : fallback;

export function setupClipboard(terminal: Terminal, mac: boolean) {
  terminal.attachCustomKeyEventHandler(event => {
    if (event.isComposing || event.altKey) return true;
    const key = event.key.toLowerCase();
    if (mac) return !(event.metaKey && !event.ctrlKey && (key === 'c' || key === 'v'));
    if (!event.ctrlKey || event.metaKey) return true;
    return !(key === 'v' || (key === 'c' && (terminal.hasSelection() || event.shiftKey)));
  });
}

export class InputBuffer {
  private readonly bytes = new Uint8Array(INPUT_CAPACITY);
  private start = 0;
  private length = 0;
  inFlight = 0;

  get available() {
    return INPUT_CAPACITY - this.inFlight - this.length;
  }

  append(data: Uint8Array) {
    if (this.start + this.length + data.length > this.bytes.length) {
      this.bytes.copyWithin(0, this.start, this.start + this.length);
      this.start = 0;
    }
    this.bytes.set(data, this.start + this.length);
    this.length += data.length;
  }

  take(): number[] {
    const count = Math.min(this.length, INPUT_BATCH_BYTES);
    const chunk = Array.from(this.bytes.subarray(this.start, this.start + count));
    this.start = count === this.length ? 0 : this.start + count;
    this.length -= count;
    this.inFlight = count;
    return chunk;
  }

  clear() {
    this.start = 0;
    this.length = 0;
  }
}

type Session = {
  id: string;
  address: Address;
  phase: 'preparing' | 'connecting' | 'ready' | 'closing' | 'closeFailed';
  registration: Promise<void> | null;
  lastSize: Size | null;
  resizing: boolean;
  input: InputBuffer;
  inputTimer: number | null;
  outputPending: boolean;
  terminalFailure?: string;
  wasReady: boolean;
  keepalive: Keepalive;
};

export class SshWorkspace {
  private terminal!: Terminal;
  private fit!: FitAddon;
  private terminalUsed = false;
  private session: Session | null = null;
  private measured: Size | null = null;
  private readonly observer: ResizeObserver;
  private resizeFrame: number | null = null;
  private disposed = false;
  private overflow = false;
  private active = false;
  private closing: Promise<boolean> | null = null;

  constructor(
    private readonly element: HTMLElement,
    private readonly showStatus: (status: Status) => void,
    private readonly showProgress: (stage: ConnectionStage) => void,
    private readonly showOverflow: (overflow: boolean) => void,
    private readonly mac: boolean,
    private readonly showLogWarning: (message: string) => void,
    private appearance: Appearance,
  ) {
    this.openTerminal();
    this.observer = new ResizeObserver(this.scheduleMeasure);
    this.observer.observe(element);
    window.addEventListener('resize', this.scheduleMeasure);
    void document.fonts.ready.then(this.scheduleMeasure);
    this.scheduleMeasure();
  }

  private search!: SearchAddon;

  findOutput(term: string, backward: boolean) {
    return backward ? this.search.findPrevious(term) : this.search.findNext(term);
  }

  clearBuffer() {
    this.terminal.clearSelection();
    this.terminal.clear();
    this.focus();
  }

  setAppearance(appearance: Appearance) {
    this.appearance = appearance;
    this.terminal.options = terminalOptions(appearance);
    this.scheduleMeasure();
  }

  private openTerminal() {
    this.fit = new FitAddon();
    this.search = new SearchAddon();
    this.terminal = new Terminal({
      ...terminalOptions(this.appearance),
      scrollback: 3000,
      cursorBlink: false,
      disableStdin: true,
    });
    this.terminal.loadAddon(this.fit);
    this.terminal.loadAddon(this.search);
    this.terminal.parser.registerOscHandler(8, () => true);
    this.terminal.open(this.element);
    this.terminal.textarea?.setAttribute('aria-label', 'SSH 终端输入');
    setupClipboard(this.terminal, this.mac);
    this.terminal.onData((data) => this.queueInput(data, false));
    this.terminal.onBinary((data) => this.queueInput(data, true));
  }

  setActive(active: boolean) {
    this.active = active;
    if (active) this.scheduleMeasure();
  }

  focus() {
    if (this.active && this.session?.phase === 'ready') this.terminal.focus();
  }

  private readonly scheduleMeasure = () => {
    if (this.disposed || this.resizeFrame !== null) return;
    this.resizeFrame = window.requestAnimationFrame(() => {
      this.resizeFrame = null;
      this.measure();
    });
  };

  private measure(): Size | null {
    if (!this.element.clientWidth || !this.element.clientHeight) return null;
    let proposed = this.fit.proposeDimensions();
    if (!proposed) {
      this.terminal.resize(this.terminal.cols, this.terminal.rows);
      proposed = this.fit.proposeDimensions();
    }
    if (!proposed || !Number.isFinite(proposed.cols) || !Number.isFinite(proposed.rows)) return null;
    if (proposed.cols > MAX_DIMENSION || proposed.rows > MAX_DIMENSION) {
      this.terminal.resize(Math.min(proposed.cols, MAX_DIMENSION), Math.min(proposed.rows, MAX_DIMENSION));
    } else {
      this.fit.fit();
    }
    const size = { cols: this.terminal.cols, rows: this.terminal.rows };
    this.measured = size;
    if (this.session?.phase === 'ready') void this.sendResize(this.session);
    return size;
  }

  async connect(connection: Connection, confirmedFingerprint: string | null) {
    if (this.session || this.disposed) return;
    const { address } = connection;
    const hostId = connection.type === 'saved' ? connection.hostId : undefined;
    const keepalive = (hostId ? hostKeepalive(hostId) : undefined) ?? readKeepalive();
    const session: Session = {
      id: crypto.randomUUID(), address, keepalive, phase: 'preparing', registration: null, lastSize: null,
      resizing: false, input: new InputBuffer(), inputTimer: null, outputPending: false, wasReady: false,
    };
    this.session = session;
    this.fillOverflow(false);
    this.showStatus({ type: 'preparing', address });
    try {
      const connectionArgs = connection.type === 'manual'
        ? { command: 'ssh_connect', request: { ...address, auth: await connection.loadAuth() } }
        : { command: 'ssh_connect_saved', request: {
          hostId: connection.hostId, host: address.host, port: address.port, username: address.username,
          ...(connection.address.proxy && { proxy: connection.address.proxy }),
          authMethod: connection.authMethod, auth: await connection.loadAuth(), passphrase: connection.passphrase,
        } };
      if (this.session !== session) return;
      if (this.terminalUsed) {
        // A queued write from the old session must never reach the new terminal.
        this.terminal.dispose();
        this.openTerminal();
        this.terminalUsed = false;
      }
      const size = this.measure() ?? this.measured ?? { cols: this.terminal.cols, rows: this.terminal.rows };
      this.terminal.resize(size.cols, size.rows);
      session.lastSize = size;
      session.phase = 'connecting';
      this.showStatus({ type: 'connecting', address });
      const onEvent = new Channel<SessionEvent>((event) => this.receive(session, event));
      const setupTimeout = (hostId ? readSetupTimeout(hostId) : undefined) ?? readSetupTimeout() ?? 'standard';
      session.registration = invoke<void>(connectionArgs.command, {
        id: session.id,
        request: {
          ...connectionArgs.request, size, confirmedFingerprint, setupTimeout,
          ...(connection.jump && { jumpSessionId: connection.jump.sessionId }),
          recordLog: connection.recordLog, keepalive,
        },
        onEvent,
      });
      await session.registration;
    } catch (error) {
      if (this.session === session && session.phase !== 'closing' && session.phase !== 'closeFailed') {
        this.finish(session, { type: 'error', address, message: messageOf(error, '无法启动 SSH 连接。') });
      }
    }
  }

  private receive(session: Session, event: SessionEvent) {
    if (this.session !== session) return;
    const { address } = session;
    if (event.type === 'logWarning') { this.showLogWarning(event.message); return; }
    if (session.phase === 'closing' || session.phase === 'closeFailed') {
      if (event.type === 'closed' || event.type === 'error' || event.type === 'unknownHost' || event.type === 'hostKeyChanged') {
        this.finishClose(session);
      }
      return;
    }
    switch (event.type) {
      case 'progress':
        if (session.phase === 'connecting') this.showProgress(event.stage);
        break;
      case 'ready':
        session.phase = 'ready';
        session.wasReady = true;
        this.terminalUsed = true;
        this.terminal.options.disableStdin = false;
        this.showStatus({ type: 'ready', address, id: session.id, keepalive: session.keepalive });
        this.focus();
        this.measure();
        break;
      case 'output':
        if (session.outputPending) {
          void this.close('终端收到未同步的输出批次，已停止连接。');
          return;
        }
        session.outputPending = true;
        this.terminal.write(Uint8Array.from(event.bytes), () => {
          if (this.session !== session || session.phase !== 'ready') return;
          // Rust may send the next batch as soon as it receives this acknowledgement.
          session.outputPending = false;
          void invoke('ssh_ack', { id: session.id, sequence: event.sequence }).catch(() => {
            if (this.session === session && session.phase === 'ready') void this.close('无法确认终端输出，已停止连接。');
          });
        });
        break;
      case 'unknownHost':
      case 'hostKeyChanged':
      case 'closed':
      case 'error':
        this.finish(session, { ...event, address });
    }
  }

  private async sendResize(session: Session) {
    if (session.resizing) return;
    session.resizing = true;
    try {
      while (this.session === session && session.phase === 'ready' && this.measured && session.lastSize) {
        const size = this.measured;
        if (sameSize(size, session.lastSize)) return;
        await invoke('ssh_resize', { id: session.id, size });
        session.lastSize = size;
      }
    } catch {
      if (this.session === session && session.phase === 'ready') void this.close('无法同步远程终端尺寸，已停止连接。');
    } finally {
      session.resizing = false;
    }
  }

  private fillOverflow(overflow: boolean) {
    if (this.overflow === overflow) return;
    this.overflow = overflow;
    this.showOverflow(overflow);
  }

  inputCommand(id: string, text: string, submit: boolean) {
    if (!this.active || this.session?.id !== id || !text.trim() || /[\p{Cc}\u2028\u2029]/u.test(text)) return false;
    return this.queueInput(submit ? `${text}\r` : text, false);
  }

  private queueInput(data: string, binary: boolean) {
    const session = this.session;
    if (!session || session.phase !== 'ready' || !data.length) return false;
    if (data.length > session.input.available) {
      this.fillOverflow(true);
      return false;
    }
    const bytes = binary ? Uint8Array.from(data, (ch) => ch.charCodeAt(0)) : encoder.encode(data);
    if (bytes.length > session.input.available) {
      this.fillOverflow(true);
      return false;
    }
    session.input.append(bytes);
    if (session.input.inFlight || session.inputTimer !== null) return true;
    session.inputTimer = window.setTimeout(() => {
      session.inputTimer = null;
      void this.drainInput(session);
    }, 6);
    return true;
  }

  private async drainInput(session: Session) {
    try {
      while (this.session === session && session.phase === 'ready') {
        const bytes = session.input.take();
        if (!bytes.length) break;
        await invoke('ssh_input', { id: session.id, bytes });
      }
    } catch {
      if (this.session === session && session.phase === 'ready') void this.close('发送输入失败。为避免继续发送不完整的命令，已停止连接。');
    } finally {
      session.input.inFlight = 0;
    }
  }

  dismissOverflow() {
    this.fillOverflow(false);
  }

  private silence(session: Session) {
    if (session.inputTimer !== null) window.clearTimeout(session.inputTimer);
    session.inputTimer = null;
    session.input.clear();
    this.terminal.options.disableStdin = true;
    this.fillOverflow(false);
  }

  private finish(session: Session, status: Status) {
    this.silence(session);
    this.session = null;
    if (!this.disposed) this.showStatus(status);
  }

  private finishClose(session: Session) {
    const { address, terminalFailure, wasReady } = session;
    this.finish(session, terminalFailure
      ? { type: 'error', address, message: terminalFailure }
      : { type: wasReady ? 'disconnected' : 'cancelled', address });
  }

  close(terminalFailure?: string): Promise<boolean> {
    if (this.closing) return this.closing;
    const session = this.session;
    if (!session) return Promise.resolve(true);
    if (terminalFailure !== undefined) session.terminalFailure = terminalFailure;
    this.closing = this.closeSession(session).finally(() => { this.closing = null; });
    return this.closing;
  }

  private async closeSession(session: Session) {
    session.phase = 'closing';
    this.silence(session);
    if (!this.disposed) this.showStatus({ type: 'closing', address: session.address });
    const registered = await session.registration?.then(() => true, () => false);
    if (registered && this.session === session) {
      try {
        await invoke('ssh_close', { id: session.id });
      } catch {
        if (this.session !== session) return true;
        session.phase = 'closeFailed';
        if (!this.disposed) this.showStatus({ type: 'closeFailed', address: session.address, message: '未能关闭会话，请重试关闭。' });
        return false;
      }
    }
    if (this.session === session) this.finishClose(session);
    return true;
  }

  dispose() {
    this.disposed = true;
    void this.close();
    this.observer.disconnect();
    window.removeEventListener('resize', this.scheduleMeasure);
    if (this.resizeFrame !== null) window.cancelAnimationFrame(this.resizeFrame);
    this.terminal.dispose();
  }
}
