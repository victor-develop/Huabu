// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { readBridgeEnv } from '../src/env.js';

import type { FetchFn } from '../src/huabu/client.js';
import type { BridgeEnv, BridgePaths } from '../src/types.js';

export const ORIGIN = 'http://127.0.0.1:3001';
export const FAKE_TOKEN = 'tok-secret-123';
export const LOCAL_DEVICE = 'device-local';

export interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

export interface FakeHuabu {
  fetch: FetchFn;
  requests: RecordedRequest[];
  state: {
    up: boolean;
    configured: boolean;
    /** Status `PUT /api/workspace` answers with; 200 configures the server. */
    setHomeStatus: number;
    devices: string[];
    localAgentletId: string | null;
    profiles: Record<string, unknown>[];
    canvases: { canvasId: string; title: string | null }[];
    credentialsStatus: number;
    /** Status every route answers with when not 200 (e.g. 401). */
    gateStatus: number;
  };
  calls(method: string, path: string): RecordedRequest[];
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** In-memory stand-in for the Huabu routes the bridge calls. */
export function fakeHuabu(
  overrides: Partial<FakeHuabu['state']> = {},
): FakeHuabu {
  const state: FakeHuabu['state'] = {
    up: true,
    configured: true,
    setHomeStatus: 200,
    devices: [LOCAL_DEVICE],
    localAgentletId: LOCAL_DEVICE,
    profiles: [],
    canvases: [],
    credentialsStatus: 200,
    gateStatus: 200,
    ...overrides,
  };
  const requests: RecordedRequest[] = [];
  let counter = 0;

  const fetchImpl = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    if (!state.up) {
      throw new TypeError('fetch failed');
    }
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(
        ([key, value]) => [key.toLowerCase(), value],
      ),
    );
    const body =
      typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({ method, path: url.pathname, headers, body });
    const route = `${method} ${url.pathname}`;
    if (state.gateStatus !== 200) {
      return json(state.gateStatus, { message: 'Authentication required' });
    }

    if (route === 'GET /api/workspace') {
      return json(200, {
        mode: 'free',
        configured: state.configured,
        workspaceId: state.configured
          ? '11111111-1111-4111-8111-111111111111'
          : null,
        path: state.configured ? '/tmp/home' : null,
        name: state.configured ? 'home' : null,
        worldCanvasId: null,
        capabilities: { canChangeWorkspace: true, nativePicker: false },
      });
    }
    if (route === 'PUT /api/workspace') {
      if (state.setHomeStatus !== 200) {
        return json(state.setHomeStatus, { message: 'Workspace is locked' });
      }
      state.configured = true;
      return json(200, {
        mode: 'free',
        configured: true,
        workspaceId: '11111111-1111-4111-8111-111111111111',
        path: (body as { path: string }).path,
        name: 'home',
        worldCanvasId: null,
        capabilities: { canChangeWorkspace: true, nativePicker: false },
      });
    }
    if (!state.configured) {
      return json(503, { message: 'Workspace has not been configured yet.' });
    }
    if (route === 'POST /api/acp/connection-credentials') {
      return state.credentialsStatus === 200
        ? json(200, { token: FAKE_TOKEN, maxAgents: 4 })
        : json(state.credentialsStatus, { message: 'Forbidden' });
    }
    if (route === 'GET /api/acp/profiles') {
      return json(200, {
        profiles: state.profiles,
        selectableProfileIds: state.profiles.map((item) => item.id),
        connectedDevices: state.devices.map((agentletId) => ({
          agentletId,
          displayName: agentletId,
          version: '1.0.0',
          connectedAt: '2026-01-01T00:00:00.000Z',
          profileCount: 0,
        })),
        folderPickerAgentletId: state.localAgentletId,
        agentlet: null,
      });
    }
    if (route === 'POST /api/acp/profiles') {
      const profile = { id: `profile-${++counter}`, ...(body as object) };
      state.profiles.push(profile);
      return json(200, profile);
    }
    if (route === 'GET /api/canvas') {
      return json(200, {
        canvases: state.canvases.map((item) => ({
          ...item,
          nodeCount: 0,
          createdAt: 1,
          updatedAt: 1,
        })),
      });
    }
    if (route === 'POST /api/canvas') {
      const canvas = {
        canvasId: `canvas-new-${++counter}`,
        title: (body as { title?: string }).title ?? null,
      };
      state.canvases.push(canvas);
      return json(201, canvas);
    }
    const agent = /^\/api\/rfs\/([^/]+)\/agent$/.exec(url.pathname);
    if (method === 'POST' && agent) {
      if (headers.authorization !== `Bearer ${FAKE_TOKEN}`) {
        return json(401, { message: 'Unauthorized' });
      }
      const canvasId = decodeURIComponent(agent[1]);
      if (!state.canvases.some((item) => item.canvasId === canvasId)) {
        return json(404, { error: 'not found', code: 'canvas_not_found' });
      }
      counter += 1;
      return json(201, {
        nodeId: `node-${counter}`,
        threadId: `thread-${counter}`,
        profileId: (body as { profileId: string }).profileId,
        parentConnection: 'not_requested',
        warnings: [],
      });
    }
    return json(404, { message: 'Not found' });
  };

  return {
    fetch: fetchImpl as FetchFn,
    requests,
    state,
    calls: (method, path) =>
      requests.filter((item) => item.method === method && item.path === path),
  };
}

/** Bridge env for a temp home with no ambient session identity. */
export function testEnv(
  paths: BridgePaths,
  overrides: Partial<BridgeEnv> = {},
): BridgeEnv {
  return {
    ...readBridgeEnv({ HUABU_CLAUDE_BRIDGE_HOME: paths.home }),
    origin: ORIGIN,
    ...overrides,
  };
}

export function capture(): {
  out: string[];
  err: string[];
  stdout: (text: string) => void;
  stderr: (text: string) => void;
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    stdout: (text) => void out.push(text),
    stderr: (text) => void err.push(text),
  };
}
