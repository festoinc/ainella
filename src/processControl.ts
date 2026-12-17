import type { ChildProcess } from 'node:child_process';

export function killProcessGroup(
  child: Pick<ChildProcess, 'pid'>,
  signal: NodeJS.Signals = 'SIGTERM',
  graceMs = 2000,
): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      return;
    }
  }
  if (signal !== 'SIGKILL' && graceMs >= 0) {
    const timer = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    }, graceMs);
    timer.unref?.();
  }
}
