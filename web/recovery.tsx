import { useEffect, useState } from 'react';
import type { Status } from './session';

const delays = [2, 5, 10, 20, 30];
const pending = new Set<Recovery>();
const running = new Set<Recovery>();

function drain() {
  for (const item of pending) {
    if (running.size >= 2) break;
    pending.delete(item);
    running.add(item);
    item.start();
  }
}

export type Retry = { number: number; phase: 'waiting' | 'queued' | 'connecting'; due: number };

export class Recovery {
  enabled = false;
  retry?: Retry;
  get label() {
    if (!this.retry) return undefined;
    return `${this.retry.phase === 'connecting' ? '正在重连' : '等待重连'} ${this.retry.number}/${delays.length}`;
  }
  private timer?: number;
  private online = false;
  get ready() { return this.online; }
  private attempts = 0;
  private stableAt = 0;
  private connect?: () => void;

  constructor(private publish: (retry?: Retry) => void) {}

  private release() {
    window.clearTimeout(this.timer);
    pending.delete(this);
    if (running.delete(this)) queueMicrotask(drain);
  }

  stop() {
    this.release();
    this.retry = undefined;
    this.connect = undefined;
    this.online = false;
    this.attempts = 0;
    this.enabled = false;
  }

  observe(status: Status, connect: () => void) {
    if (status.type === 'preparing' || status.type === 'connecting') return;
    this.release();
    const wasReady = this.ready;
    this.online = status.type === 'ready';
    if (this.ready) {
      if (!this.retry) this.attempts = 0;
      // A flapping server cannot reset the retry budget by briefly accepting a shell.
      this.stableAt = performance.now() + 30_000;
      this.retry = undefined;
      this.connect = undefined;
      this.publish();
      return;
    }
    if (wasReady && performance.now() >= this.stableAt) this.attempts = 0;
    if (this.enabled && (wasReady || this.retry) && status.type === 'error' && status.retryable === true) {
      const delay = delays[this.attempts];
      if (delay !== undefined) {
        const ms = delay * 1000 + Math.floor(Math.random() * 500);
        this.retry = { number: this.attempts + 1, phase: 'waiting', due: performance.now() + ms };
        this.connect = connect;
        this.timer = window.setTimeout(() => this.now(), ms);
        this.publish(this.retry);
        return;
      }
    }
    this.stop();
    this.publish();
  }

  now() {
    if (this.retry?.phase !== 'waiting') return;
    window.clearTimeout(this.timer);
    this.retry = { ...this.retry, phase: 'queued' };
    this.publish(this.retry);
    pending.add(this);
    drain();
  }

  start() {
    if (!this.retry || !this.connect) return;
    this.attempts++;
    this.retry = { ...this.retry, phase: 'connecting' };
    this.publish(this.retry);
    this.connect();
  }
}

function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
}

export function OnlineDuration({ since }: { since: number }) {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(performance.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <p className="hint">在线时长 {elapsed(now - since)}</p>;
}

export function RecoveryCard({ retry, cancel, now }: { retry: Retry; cancel: () => void; now: () => void }) {
  const [time, setTime] = useState(() => performance.now());
  useEffect(() => {
    if (retry.phase !== 'waiting') return;
    const timer = window.setInterval(() => setTime(performance.now()), 250);
    return () => clearInterval(timer);
  }, [retry]);
  const remaining = Math.max(0, Math.ceil((retry.due - time) / 1000));
  return <section className="recovery-card" aria-label="SSH 自动重连">
    <strong role="status">{retry.phase === 'waiting' ? `网络中断 · ${remaining} 秒后重连` : retry.phase === 'queued' ? '等待重连名额' : '正在重连'} · {retry.number}/{delays.length}</strong>
    <small>将建立新会话，不重放输入。请核对上次操作结果。</small>
    <div>{retry.phase === 'waiting' && <button type="button" className="terminal-button" onClick={now}>立即重连</button>}
      <button type="button" className="terminal-button" onClick={cancel}>取消重连</button></div>
  </section>;
}
