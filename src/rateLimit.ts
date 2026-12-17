import { createHash } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Config } from './config.js';
import { AppError, toErrorEnvelope } from './errors.js';
import { logger } from './logger.js';

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSeconds: number;
  retryAfterSeconds: number;
}

interface WindowEntry {
  windowStart: number;
  count: number;
}

export class WindowRateLimiter {
  private readonly buckets = new Map<string, WindowEntry>();
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly timer: NodeJS.Timeout | null;

  constructor(options: { windowMs?: number; now?: () => number; pruneIntervalMs?: number } = {}) {
    this.windowMs = options.windowMs ?? 60_000;
    this.now = options.now ?? (() => Date.now());
    const pruneInterval = options.pruneIntervalMs ?? 60_000;
    this.timer =
      pruneInterval > 0
        ? setInterval(() => this.prune(), pruneInterval)
        : null;
    this.timer?.unref?.();
  }

  check(key: string, limit: number, at = this.now()): RateLimitResult {
    const windowStart = Math.floor(at / this.windowMs) * this.windowMs;
    let entry = this.buckets.get(key);
    if (!entry || entry.windowStart !== windowStart) {
      entry = { windowStart, count: 0 };
      this.buckets.set(key, entry);
    }
    entry.count += 1;
    const resetAt = windowStart + this.windowMs;
    const resetSeconds = Math.max(1, Math.ceil((resetAt - at) / 1000));
    if (entry.count > limit) {
      return {
        allowed: false,
        limit,
        remaining: 0,
        resetSeconds,
        retryAfterSeconds: resetSeconds,
      };
    }
    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - entry.count),
      resetSeconds,
      retryAfterSeconds: 0,
    };
  }

  prune(at = this.now()): void {
    for (const [key, entry] of this.buckets.entries()) {
      if (entry.windowStart + this.windowMs <= at) this.buckets.delete(key);
    }
  }

  size(): number {
    return this.buckets.size;
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.buckets.clear();
  }
}

export type RateLimitBucket = 'mcp' | 'api' | 'test-assets-writes' | 'settings-writes';

function tokenHash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16);
}

export function rateLimitIdentity(req: Request, kind: 'mcp' | 'ui'): string {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  if (kind === 'mcp') {
    const auth = (req.header('authorization') || '').trim();
    const match = /^Bearer\s+(.+)$/i.exec(auth);
    return `mcp:${tokenHash(match ? match[1].trim() : 'anonymous')}:${ip}`;
  }
  const ui = (req as Request & { authPrincipal?: string }).authPrincipal || 'ui';
  return `ui:${tokenHash(ui)}:${ip}`;
}

export function createRateLimitMiddleware(options: {
  bucket: RateLimitBucket;
  limit: number;
  config: Config;
  limiter: WindowRateLimiter;
  transport: 'api' | 'mcp';
}): (req: Request, res: Response, next: NextFunction) => void {
  const { bucket, limit, config, limiter, transport } = options;
  return (req, res, next) => {
    if (!config.rateLimitEnabled) return next();
    const identity = rateLimitIdentity(req, transport === 'mcp' ? 'mcp' : 'ui');
    const key = `${bucket}:${identity}`;
    const result = limiter.check(key, limit);
    res.setHeader('X-RateLimit-Limit', String(result.limit));
    res.setHeader('X-RateLimit-Remaining', String(result.remaining));
    res.setHeader('X-RateLimit-Reset', String(result.resetSeconds));
    if (result.allowed) return next();

    res.setHeader('Retry-After', String(result.retryAfterSeconds));
    logger.warn('Rate limit exceeded', {
      event: 'rate_limited',
      bucket,
      path: req.path,
      method: req.method,
      retryAfterSeconds: result.retryAfterSeconds,
      requestId: res.locals.requestId,
      limit: result.limit,
    });
    if (transport === 'mcp') {
      const body = req.body && typeof req.body === 'object' ? (req.body as { id?: unknown }) : null;
      res.status(429).json({
        jsonrpc: '2.0',
        error: {
          code: -32029,
          message: 'Rate limit exceeded',
          data: {
            code: 'RATE_LIMITED',
            message: 'Rate limit exceeded',
            details: { bucket, retry_after_seconds: result.retryAfterSeconds },
          },
        },
        id: body && body.id !== undefined ? body.id : null,
      });
      return;
    }
    const error = new AppError('RATE_LIMITED', 'Rate limit exceeded', {
      details: { bucket, retry_after_seconds: result.retryAfterSeconds },
    });
    const envelope = toErrorEnvelope(error);
    res.status(envelope.status).json(envelope.body);
  };
}
