// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { SessionDeps } from '../claude/sessions.js';
import type { FetchFn } from '../huabu/client.js';
import type { BridgeEnv, BridgePaths } from '../types.js';

/** Injection points shared by every CLI command; all default to the real thing. */
export interface CommandContext {
  env?: BridgeEnv;
  paths?: BridgePaths;
  cwd?: string;
  fetch?: FetchFn;
  sessionDeps?: SessionDeps;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}
