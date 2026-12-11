// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { FAKE_TOKEN, fakeHuabu, LOCAL_DEVICE, ORIGIN } from './fake-huabu.js';
import {
  canvasNodeUrl,
  createHuabuClient,
  HuabuHttpError,
  rfsUrl,
} from '../src/huabu/client.js';

describe('createHuabuClient', () => {
  it('reports reachability without throwing', async () => {
    const server = fakeHuabu();
    const client = createHuabuClient({ origin: ORIGIN, fetch: server.fetch });
    expect(await client.isReachable()).toBe(true);
    // A server that answers 401 still owns the port.
    server.state.gateStatus = 401;
    expect(await client.isReachable()).toBe(true);
    server.state.up = false;
    expect(await client.isReachable()).toBe(false);
  });

  it('sets the Home folder with PUT /api/workspace', async () => {
    const server = fakeHuabu({ configured: false });
    const client = createHuabuClient({ origin: ORIGIN, fetch: server.fetch });
    expect((await client.setWorkspacePath('/tmp/home')).configured).toBe(true);
    expect(server.calls('PUT', '/api/workspace')[0]).toMatchObject({
      body: { path: '/tmp/home' },
      headers: { 'content-type': 'application/json' },
    });
  });

  it('reads the workspace state, including an unconfigured one', async () => {
    const server = fakeHuabu({ configured: false });
    const client = createHuabuClient({ origin: ORIGIN, fetch: server.fetch });
    expect(await client.isReachable()).toBe(true);
    expect(await client.getWorkspace()).toEqual({
      configured: false,
      workspaceId: null,
      name: null,
      canCreateSpaces: true,
    });
  });

  it('fetches the connection token with an empty JSON body and no Origin', async () => {
    const server = fakeHuabu();
    const client = createHuabuClient({ origin: ORIGIN, fetch: server.fetch });
    expect(await client.getConnectionToken()).toBe(FAKE_TOKEN);
    const [request] = server.calls('POST', '/api/acp/connection-credentials');
    expect(request.body).toEqual({});
    expect(request.headers['content-type']).toBe('application/json');
    expect(request.headers.origin).toBeUndefined();
    expect(request.headers.authorization).toBeUndefined();
  });

  it('creates an acp-command profile with the server body shape', async () => {
    const server = fakeHuabu();
    const client = createHuabuClient({ origin: ORIGIN, fetch: server.fetch });
    const profile = await client.createProfile({
      alias: 'Claude Desktop session',
      agentletId: LOCAL_DEVICE,
      command: "'/usr/bin/node' '/x/cli.js' acp",
      workingDirPath: '/tmp/ws',
    });
    expect(server.calls('POST', '/api/acp/profiles')[0].body).toEqual({
      alias: 'Claude Desktop session',
      agentletId: LOCAL_DEVICE,
      workingDirPath: '/tmp/ws',
      launch: {
        kind: 'acp-command',
        command: "'/usr/bin/node' '/x/cli.js' acp",
      },
    });
    expect(profile.id).toBe('profile-1');
    const directory = await client.getProfileDirectory();
    expect(directory.localAgentletId).toBe(LOCAL_DEVICE);
    expect(directory.connectedDevices).toEqual([
      { agentletId: LOCAL_DEVICE, displayName: LOCAL_DEVICE },
    ]);
    expect(directory.profiles).toHaveLength(1);
  });

  it('creates and finds Spaces', async () => {
    const server = fakeHuabu();
    const client = createHuabuClient({ origin: ORIGIN, fetch: server.fetch });
    const space = await client.createSpace('Claude · demo');
    expect(space.title).toBe('Claude · demo');
    expect(await client.listSpaces()).toEqual([space]);
  });

  it('creates a create-only Agent Node with the bearer token', async () => {
    const server = fakeHuabu({
      canvases: [{ canvasId: 'canvas-1', title: 'A' }],
    });
    const client = createHuabuClient({ origin: ORIGIN, fetch: server.fetch });
    const node = await client.createAgentNode({
      canvasId: 'canvas-1',
      profileId: 'profile-9',
      workingDirPath: '/work',
      token: FAKE_TOKEN,
    });
    expect(node).toEqual({
      nodeId: 'node-1',
      threadId: 'thread-1',
      profileId: 'profile-9',
    });
    const [request] = server.calls('POST', '/api/rfs/canvas-1/agent');
    expect(request.headers['x-huabu-agent-start']).toBe('false');
    expect(request.headers.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(request.body).toEqual({
      profileId: 'profile-9',
      workingDirPath: '/work',
    });
  });

  it('raises HuabuHttpError without leaking the token', async () => {
    const server = fakeHuabu();
    const client = createHuabuClient({ origin: ORIGIN, fetch: server.fetch });
    const failure = await client
      .createAgentNode({
        canvasId: 'nope',
        profileId: 'p',
        workingDirPath: '/work',
        token: FAKE_TOKEN,
      })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HuabuHttpError);
    expect((failure as HuabuHttpError).status).toBe(404);
    expect((failure as HuabuHttpError).code).toBe('canvas_not_found');
    expect((failure as HuabuHttpError).message).not.toContain(FAKE_TOKEN);
  });

  it('maps a network failure to status 0', async () => {
    const server = fakeHuabu({ up: false });
    const client = createHuabuClient({ origin: ORIGIN, fetch: server.fetch });
    await expect(client.listSpaces()).rejects.toMatchObject({ status: 0 });
  });
});

describe('url helpers', () => {
  it('builds the RFS base URL and the node deep link', () => {
    expect(rfsUrl(`${ORIGIN}/`, 'canvas-1')).toBe(`${ORIGIN}/api/rfs/canvas-1`);
    expect(canvasNodeUrl(ORIGIN, 'canvas 1', 'node&1')).toBe(
      `${ORIGIN}/canvas/canvas%201?node=node%261`,
    );
  });
});
