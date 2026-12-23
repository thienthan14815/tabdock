import { readFileSync } from 'node:fs';
import { cpus, freemem, totalmem } from 'node:os';

export interface LoadSample {
  /** Fraction of CPU time in use across all cores since the previous tick, 0..1. */
  cpu: number | null;
  /** Fraction of physical memory in use, 0..1. */
  memory: number | null;
}

interface CpuTotals {
  idle: number;
  total: number;
}

function readCpuTotals(): CpuTotals {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus()) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.irq + cpu.times.idle;
  }
  return { idle, total };
}

function readAvailableMemory(): number {
  if (process.platform === 'linux') {
    try {
      const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(readFileSync('/proc/meminfo', 'utf8'));
      if (match?.[1]) return Number(match[1]) * 1024;
    } catch {
      // Fall through to the portable estimate.
    }
  }
  return freemem();
}

export class Monitor {
  readonly #intervalMs: number;
  #timer: NodeJS.Timeout | null = null;
  #previous: CpuTotals = readCpuTotals();
  #cpu: number | null = null;

  constructor(intervalMs = 5000) {
    this.#intervalMs = intervalMs;
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.#tick(), this.#intervalMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  sample(): LoadSample {
    const total = totalmem();
    const memory = total > 0 ? Math.min(1, Math.max(0, (total - readAvailableMemory()) / total)) : null;
    return { cpu: this.#cpu, memory };
  }

  #tick(): void {
    const current = readCpuTotals();
    const totalDelta = current.total - this.#previous.total;
    const idleDelta = current.idle - this.#previous.idle;
    if (totalDelta > 0) this.#cpu = Math.min(1, Math.max(0, 1 - idleDelta / totalDelta));
    this.#previous = current;
  }
}
