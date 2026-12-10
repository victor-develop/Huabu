// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { SessionDeps } from '../claude/sessions.js';
import type { FetchFn } from '../huabu/client.js';
import type { BridgeEnv, BridgePaths } from '../types.js';

/** Injection points shared by every CLI command; all default to the real thing. */
export interface CommandContext {
  /** Defaults to `readBridgeEnv()`. */
  env?: BridgeEnv;
  /** Defaults to `bridgePaths(env.home)`. */
  paths?: BridgePaths;
  /** Defaults to `process.cwd()`. */
  cwd?: string;
  fetch?: FetchFn;
  sessionDeps?: SessionDeps;
  /** Defaults to `process.stdout.write`. */
  stdout?: (text: string) => void;
  /** Defaults to `process.stderr.write`. */
  stderr?: (text: string) => void;
}
