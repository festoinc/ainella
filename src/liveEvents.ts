/**
 * In-process live change notifier for the dashboard SSE stream.
 *
 * Hints are deliberately lightweight metadata only: a resource name, an optional
 * request id, and a timestamp. Never put payloads, credentials, tokens or
 * artifact/document content into a hint.
 */
export interface LiveRefreshHint {
  resource: string;
  requestId: string | null;
  timestamp: string;
}

export type LiveHintListener = (hint: LiveRefreshHint, id: number) => void;

export class LiveEventBus {
  private readonly listeners = new Set<LiveHintListener>();
  private readonly connectionCleanups = new Set<() => void>();
  private sequence = 0;

  emit(resource: string, options: { requestId?: string | null; timestamp?: string } = {}): void {
    const hint: LiveRefreshHint = {
      resource,
      requestId: options.requestId ?? null,
      timestamp: options.timestamp ?? new Date().toISOString(),
    };
    this.sequence += 1;
    const id = this.sequence;
    for (const listener of [...this.listeners]) {
      try {
        listener(hint, id);
      } catch {
        // A broken client listener must never disrupt runtime mutations.
      }
    }
  }

  subscribe(listener: LiveHintListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Track a live connection cleanup callback so runtime shutdown can end open
   * streams promptly (and tests/processes never hang waiting on SSE clients).
   */
  registerConnection(cleanup: () => void): () => void {
    this.connectionCleanups.add(cleanup);
    return () => {
      this.connectionCleanups.delete(cleanup);
    };
  }

  closeAll(): void {
    for (const cleanup of [...this.connectionCleanups]) {
      try {
        cleanup();
      } catch {
        // ignore cleanup failures during shutdown
      }
    }
    this.connectionCleanups.clear();
    this.listeners.clear();
  }

  listenerCount(): number {
    return this.listeners.size;
  }

  connectionCount(): number {
    return this.connectionCleanups.size;
  }
}
