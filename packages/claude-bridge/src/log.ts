// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  renameSync,
  statSync,
} from 'node:fs';
import { dirname } from 'node:path';

import type { LogLevel, Logger } from './types.js';

const ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/** A log file over this size is rotated to `<file>.1` when a logger opens it. */
const ROTATE_BYTES = 5 * 1024 * 1024;
const REDACTED_KEY = /token|secret|password|authorization|credential/i;

export interface LoggerOptions {
  /** Appended to with mode 0600; omitted means no file output. */
  file?: string;
  /** Mirror lines to stderr (default true). Stdout is never written. */
  stderr?: boolean;
  level?: LogLevel;
  /** Prefix that tags the emitting component, e.g. `acp`. */
  scope?: string;
  write?: (line: string) => void;
  now?: () => Date;
}

function redact(value: unknown, depth = 0): unknown {
  if (value instanceof Error) {
    return value.message;
  }
  if (value === null || typeof value !== 'object' || depth > 4) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redact(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = REDACTED_KEY.test(key) ? '[redacted]' : redact(item, depth + 1);
  }
  return out;
}

/**
 * Line logger for the bridge. Callers must not pass tokens or message bodies
 * at info level or above; keys that look like secrets are redacted regardless.
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  const threshold = ORDER[options.level ?? 'info'];
  const toStderr = options.stderr ?? true;
  const now = options.now ?? (() => new Date());
  let fileReady = false;
  let fileBroken = false;

  function toFile(line: string): void {
    if (!options.file || fileBroken) {
      return;
    }
    try {
      if (!fileReady) {
        mkdirSync(dirname(options.file), { recursive: true, mode: 0o700 });
        try {
          if (statSync(options.file).size > ROTATE_BYTES) {
            renameSync(options.file, `${options.file}.1`);
          }
        } catch {
          // No log file yet.
        }
      }
      appendFileSync(options.file, line, { mode: 0o600 });
      if (!fileReady) {
        chmodSync(options.file, 0o600);
        fileReady = true;
      }
    } catch {
      fileBroken = true;
    }
  }

  function emit(
    level: LogLevel,
    message: string,
    fields?: Record<string, unknown>,
  ): void {
    if (ORDER[level] < threshold) {
      return;
    }
    const scope = options.scope ? ` [${options.scope}]` : '';
    const extra =
      fields && Object.keys(fields).length > 0
        ? ` ${JSON.stringify(redact(fields))}`
        : '';
    const line = `${now().toISOString()} ${level.toUpperCase()}${scope} ${message}${extra}\n`;
    if (options.write) {
      options.write(line);
      return;
    }
    toFile(line);
    if (toStderr) {
      process.stderr.write(line);
    }
  }

  return {
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),
  };
}
