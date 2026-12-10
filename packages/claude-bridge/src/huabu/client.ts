// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

// HTTP client for a local Huabu server. Shapes mirror the server routes:
//   GET  /api/workspace                      (workspace.route.ts)
//   POST /api/acp/connection-credentials     (acp/connection-token.route.ts)
//   GET|POST /api/acp/profiles               (acp/profiles.route.ts)
//   GET|POST /api/canvas                     (canvas/canvas.route.ts)
//   POST /api/rfs/:canvasId/agent            (remote_fs/rfs.route.ts)
// Requests carry no Origin and no cookie: over loopback the local identity
// provider admits them as the owner, and the cross-origin write guard lets
// loopback writes through.

export type FetchFn = typeof fetch;

export interface HuabuClientOptions {
  /** Normalized origin, e.g. `http://127.0.0.1:3001`. */
  origin: string;
  /** Defaults to global `fetch`. */
  fetch?: FetchFn;
  /** Per-request timeout, default 10000. */
  timeoutMs?: number;
}

export interface HuabuAgentProfile {
  id: string;
  alias: string;
  agentletId: string;
  launch: { kind: string; command?: string };
  workingDirPath?: string;
}

export interface HuabuDevice {
  agentletId: string;
  displayName: string;
}

/** The parts of `GET /api/acp/profiles` the bridge needs. */
export interface HuabuProfileDirectory {
  profiles: HuabuAgentProfile[];
  /** Profiles whose device is connected right now. */
  selectableProfileIds: string[];
  connectedDevices: HuabuDevice[];
  /** Device identity persisted on the server's own machine, when known. */
  localAgentletId: string | null;
}

/** The parts of `GET /api/workspace` the bridge needs. */
export interface HuabuWorkspace {
  /** False until the user has chosen a Home folder. */
  configured: boolean;
  workspaceId: string | null;
  name: string | null;
  /** False only when the server says the caller may not create Spaces. */
  canCreateSpaces: boolean;
}

export interface HuabuSpace {
  canvasId: string;
  title: string | null;
}

export interface HuabuAgentNode {
  nodeId: string;
  threadId: string;
  profileId: string;
}

export interface CreateProfileInput {
  alias: string;
  /** Device that runs the command (the server's local built-in agentlet). */
  agentletId: string;
  /** Shell string of the `acp-command` launch (trusted absolute paths only). */
  command: string;
  /** Absolute path of an existing directory on that device. */
  workingDirPath: string;
}

export interface CreateAgentNodeInput {
  canvasId: string;
  profileId: string;
  /** Session cwd. */
  workingDirPath: string;
  /** Connection token; sent as bearer, never logged. */
  token: string;
}

/** HTTP error from the Huabu server; `message` never contains tokens. */
export class HuabuHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Machine-readable `code` of the error body, when the server sent one. */
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = 'HuabuHttpError';
  }
}

export interface HuabuClient {
  readonly origin: string;
  /** True when the server answers `GET /api/workspace`. Never throws. */
  isReachable(): Promise<boolean>;
  getWorkspace(): Promise<HuabuWorkspace>;
  /** `POST /api/acp/connection-credentials` -> token (kept in memory only). */
  getConnectionToken(): Promise<string>;
  getProfileDirectory(): Promise<HuabuProfileDirectory>;
  listProfiles(): Promise<HuabuAgentProfile[]>;
  /** Creates an `acp-command` profile on `input.agentletId`. */
  createProfile(input: CreateProfileInput): Promise<HuabuAgentProfile>;
  listSpaces(): Promise<HuabuSpace[]>;
  /** Null when the Space does not exist or is not readable. */
  getSpace(canvasId: string): Promise<HuabuSpace | null>;
  createSpace(title: string): Promise<HuabuSpace>;
  /** `POST /api/rfs/:canvasId/agent` with `X-Huabu-Agent-Start: false`. */
  createAgentNode(input: CreateAgentNodeInput): Promise<HuabuAgentNode>;
}

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function required(value: unknown, what: string): string {
  const text = str(value);
  if (text === null) {
    throw new HuabuHttpError(`Unexpected Huabu response: missing ${what}`, 502);
  }
  return text;
}

function parseProfile(value: unknown): HuabuAgentProfile | null {
  if (!isRecord(value) || !isRecord(value.launch)) {
    return null;
  }
  const id = str(value.id);
  const agentletId = str(value.agentletId);
  const kind = str(value.launch.kind);
  if (!id || !agentletId || !kind) {
    return null;
  }
  const command = str(value.launch.command);
  const workingDirPath = str(value.workingDirPath);
  return {
    id,
    alias: str(value.alias) ?? id,
    agentletId,
    launch: { kind, ...(command ? { command } : {}) },
    ...(workingDirPath ? { workingDirPath } : {}),
  };
}

function requireProfile(value: unknown): HuabuAgentProfile {
  const profile = parseProfile(value);
  if (!profile) {
    throw new HuabuHttpError('Unexpected Huabu response: bad profile', 502);
  }
  return profile;
}

function parseSpace(value: unknown): HuabuSpace | null {
  if (!isRecord(value)) {
    return null;
  }
  const canvasId = str(value.canvasId);
  return canvasId ? { canvasId, title: str(value.title) } : null;
}

export function createHuabuClient(options: HuabuClientOptions): HuabuClient {
  const origin = options.origin.replace(/\/+$/, '');
  const doFetch: FetchFn = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;

  async function request(
    method: 'GET' | 'POST',
    path: string,
    init: { body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...init.headers,
    };
    let body: string | undefined;
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(init.body ?? {});
    }
    let response: Response;
    try {
      response = await doFetch(`${origin}${path}`, {
        method,
        headers,
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new HuabuHttpError(
        `Cannot reach Huabu at ${origin} (${method} ${path}): ${reason}`,
        0,
      );
    }
    const raw = await response.text();
    let parsed: unknown = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const detail = isRecord(parsed) ? str(parsed.message) : null;
      const code = isRecord(parsed) ? str(parsed.code) : null;
      throw new HuabuHttpError(
        `Huabu ${method} ${path} failed with ${response.status}` +
          (detail ? `: ${detail}` : ''),
        response.status,
        code,
      );
    }
    return parsed;
  }

  async function getProfileDirectory(): Promise<HuabuProfileDirectory> {
    const data = await request('GET', '/api/acp/profiles');
    if (!isRecord(data) || !Array.isArray(data.profiles)) {
      throw new HuabuHttpError('Unexpected Huabu response: no profiles', 502);
    }
    const devices = Array.isArray(data.connectedDevices)
      ? data.connectedDevices
      : [];
    const selectable = Array.isArray(data.selectableProfileIds)
      ? data.selectableProfileIds
      : [];
    return {
      profiles: data.profiles
        .map(parseProfile)
        .filter((profile): profile is HuabuAgentProfile => profile !== null),
      selectableProfileIds: selectable.filter(
        (id): id is string => typeof id === 'string',
      ),
      connectedDevices: devices.flatMap((device) => {
        const agentletId = isRecord(device) ? str(device.agentletId) : null;
        return agentletId && isRecord(device)
          ? [{ agentletId, displayName: str(device.displayName) ?? agentletId }]
          : [];
      }),
      localAgentletId: str(data.folderPickerAgentletId),
    };
  }

  async function listSpaces(): Promise<HuabuSpace[]> {
    const data = await request('GET', '/api/canvas');
    if (!isRecord(data) || !Array.isArray(data.canvases)) {
      throw new HuabuHttpError('Unexpected Huabu response: no canvases', 502);
    }
    return data.canvases
      .map(parseSpace)
      .filter((space): space is HuabuSpace => space !== null);
  }

  return {
    origin,

    async isReachable() {
      try {
        await request('GET', '/api/workspace');
        return true;
      } catch (error) {
        // Any HTTP answer (401 behind Basic Auth included) means a server
        // owns the port; only a transport failure means nothing is running.
        return error instanceof HuabuHttpError && error.status !== 0;
      }
    },

    async getWorkspace() {
      const data = await request('GET', '/api/workspace');
      if (!isRecord(data) || typeof data.configured !== 'boolean') {
        throw new HuabuHttpError(
          'Unexpected Huabu response: no workspace',
          502,
        );
      }
      const capabilities = isRecord(data.capabilities) ? data.capabilities : {};
      return {
        configured: data.configured,
        workspaceId: str(data.workspaceId),
        name: str(data.name),
        canCreateSpaces: capabilities.canCreateSpaces !== false,
      };
    },

    async getConnectionToken() {
      const data = await request('POST', '/api/acp/connection-credentials');
      return required(isRecord(data) ? data.token : null, 'token');
    },

    getProfileDirectory,

    async listProfiles() {
      return (await getProfileDirectory()).profiles;
    },

    async createProfile(input) {
      const data = await request('POST', '/api/acp/profiles', {
        body: {
          alias: input.alias,
          agentletId: input.agentletId,
          workingDirPath: input.workingDirPath,
          launch: { kind: 'acp-command', command: input.command },
        },
      });
      return requireProfile(data);
    },

    listSpaces,

    async getSpace(canvasId) {
      const spaces = await listSpaces();
      return spaces.find((space) => space.canvasId === canvasId) ?? null;
    },

    async createSpace(title) {
      const data = await request('POST', '/api/canvas', { body: { title } });
      const space = parseSpace(data);
      if (!space) {
        throw new HuabuHttpError('Unexpected Huabu response: no canvasId', 502);
      }
      return space;
    },

    async createAgentNode(input) {
      const data = await request(
        'POST',
        `/api/rfs/${encodeURIComponent(input.canvasId)}/agent`,
        {
          headers: {
            Authorization: `Bearer ${input.token}`,
            'X-Huabu-Agent-Start': 'false',
          },
          body: {
            profileId: input.profileId,
            workingDirPath: input.workingDirPath,
          },
        },
      );
      const record = isRecord(data) ? data : {};
      return {
        nodeId: required(record.nodeId, 'nodeId'),
        threadId: required(record.threadId, 'threadId'),
        profileId: required(record.profileId, 'profileId'),
      };
    },
  };
}

/** `<origin>/api/rfs/<canvasId>` as the RFS CLI expects in `HUABU_RFS_URL`. */
export function rfsUrl(origin: string, canvasId: string): string {
  return `${origin.replace(/\/+$/, '')}/api/rfs/${encodeURIComponent(canvasId)}`;
}

/** `<origin>/canvas/<canvasId>?node=<nodeId>`. */
export function canvasNodeUrl(
  origin: string,
  canvasId: string,
  nodeId: string,
): string {
  const base = `${origin.replace(/\/+$/, '')}/canvas/${encodeURIComponent(canvasId)}`;
  return `${base}?node=${encodeURIComponent(nodeId)}`;
}
