import { RunnerError } from './runtime.js';

export class ProcessGroups {
  private readonly groups = new Map<
    number,
    { label: string; release?: () => void; check?: NodeJS.Timeout }
  >();

  constructor(
    private readonly kill: (pid: number, signal: NodeJS.Signals | 0) => void = process.kill,
    private readonly grace = 12_000,
    private readonly forcedWait = 3_000,
    private readonly interval = 50,
  ) {}

  add(pid: number, label: string, release?: () => void) {
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new RunnerError('Invalid E2E process group');
    if (this.groups.has(pid)) throw new RunnerError('E2E process group is already tracked');
    this.groups.set(pid, { label, release });
  }

  private signal(pid: number, signal: NodeJS.Signals | 0) {
    const group = this.groups.get(pid);
    if (!group) return false;
    try {
      this.kill(-pid, signal);
      return true;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
      clearInterval(group.check);
      this.groups.delete(pid);
      group.release?.();
      return false;
    }
  }

  recordExit(pid: number) {
    const group = this.groups.get(pid);
    if (!group || group.check) return;
    const check = () => {
      try {
        return this.signal(pid, 0);
      } catch {
        // Keep checking and let teardown report a group it cannot signal.
        return true;
      }
    };
    if (check()) group.check = setInterval(check, 250).unref();
  }

  force(pid: number) {
    this.signal(pid, 'SIGKILL');
  }

  private async wait(pid: number, ms: number) {
    const until = performance.now() + ms;
    while (this.signal(pid, 0)) {
      const remaining = until - performance.now();
      if (remaining <= 0) return false;
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(this.interval, remaining)));
    }
    return true;
  }

  async stop(
    pid: number,
    {
      signal = 'SIGTERM',
      grace = this.grace,
      onForce,
    }: {
      signal?: NodeJS.Signals;
      grace?: number;
      onForce?: () => void;
    } = {},
  ) {
    if (!this.signal(pid, signal) || (await this.wait(pid, grace))) return;
    onForce?.();
    this.force(pid);
    if (!(await this.wait(pid, this.forcedWait))) {
      throw new RunnerError(`E2E process group ${pid} is still present after SIGKILL`);
    }
  }

  async stopAll(except?: number) {
    const pids = [...this.groups.keys()].filter((pid) => pid !== except);
    const results = await Promise.allSettled(pids.map((pid) => this.stop(pid)));
    if (results.some((result) => result.status === 'rejected')) {
      throw new RunnerError('Could not stop every E2E process group');
    }
  }

  remaining() {
    return [...this.groups].flatMap(([pid, { label }]) => {
      try {
        if (!this.signal(pid, 0)) return [];
      } catch {
        // A group we cannot check must still be reported.
      }
      return [`${label} (group ${pid})`];
    });
  }

  releaseRemaining() {
    for (const { check, release } of this.groups.values()) {
      clearInterval(check);
      release?.();
    }
    this.groups.clear();
  }

  forceAll() {
    for (const pid of this.groups.keys()) {
      try {
        this.force(pid);
      } catch {
        // Continue signalling other owned groups. remaining() reports survivors.
      }
    }
    return this.remaining();
  }
}

export class Interrupts {
  private readonly controller = new AbortController();
  private interrupted = false;
  readonly signal = this.controller.signal;

  constructor(
    private readonly groups: ProcessGroups,
    private readonly exit: (remaining: string[]) => void,
  ) {}

  interrupt = () => {
    if (this.interrupted) {
      this.exit(this.groups.forceAll());
    } else {
      this.interrupted = true;
      this.finish('E2E interrupted');
    }
  };

  finish(message: string) {
    this.controller.abort(new RunnerError(message));
  }

  serviceStopped(label: string) {
    this.finish(`${label} stopped during E2E`);
  }
}
