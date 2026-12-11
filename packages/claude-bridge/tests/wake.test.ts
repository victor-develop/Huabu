// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  TOAST_DONE,
  TOAST_WAKING,
  wakeDesktop,
  type ExecOutcome,
} from '../src/claude/wake.js';

const URL = 'claude://claude.ai/epitaxy/local_abc';
const CLAUDE = 'com.anthropic.claudefordesktop';

interface Screen {
  /** Bundle id in front for each successive `lsappinfo front` call; the last one repeats. */
  fronts: (string | null)[];
  openCode?: number;
}

function harness(screen: Screen) {
  const calls: string[] = [];
  const events: string[] = [];
  let clock = 0;
  let frontIndex = 0;
  let current: string | null = null;
  const exec = async (
    command: string,
    args: readonly string[],
  ): Promise<ExecOutcome> => {
    calls.push([command, ...args].join(' '));
    if (command === 'lsappinfo' && args[0] === 'front') {
      current =
        screen.fronts[Math.min(frontIndex, screen.fronts.length - 1)] ?? null;
      frontIndex += 1;
      return current
        ? { code: 0, stdout: 'ASN:0x0-0x2cd0cce:\n' }
        : { code: 1, stdout: '' };
    }
    if (command === 'lsappinfo') {
      return { code: 0, stdout: `"CFBundleIdentifier"="${String(current)}"\n` };
    }
    if (command === 'open' && args[0] !== '-b') {
      return { code: screen.openCode ?? 0, stdout: '' };
    }
    return { code: 0, stdout: '' };
  };
  const deps = {
    exec,
    toast: (text: string) => {
      events.push(`show:${text}`);
      return () => void events.push(`hide:${text}`);
    },
    sleep: async (ms: number) => {
      clock += ms;
    },
    now: () => clock,
  };
  const opens = () => calls.filter((call) => call.startsWith('open '));
  return { deps, events, opens };
}

describe('wakeDesktop', () => {
  it('hands focus back to the app that was in front, with a toast before and after', async () => {
    const { deps, events, opens } = harness({
      fronts: [
        'com.tinyspeck.slackmacgap',
        CLAUDE,
        'com.tinyspeck.slackmacgap',
      ],
    });
    const handle = await wakeDesktop(URL, { background: true }, deps);
    expect(await handle.refocus).toEqual({ restored: true });
    expect(opens()).toEqual([
      `open -g ${URL}`,
      'open -b com.tinyspeck.slackmacgap',
    ]);
    expect(events).toEqual([
      `show:${TOAST_WAKING}`,
      `hide:${TOAST_WAKING}`,
      `show:${TOAST_DONE}`,
    ]);
  });

  it('hands focus back again when Claude comes forward a second time', async () => {
    const { deps, events, opens } = harness({
      fronts: [
        'com.apple.Safari',
        CLAUDE,
        'com.apple.Safari',
        CLAUDE,
        'com.apple.Safari',
      ],
    });
    const handle = await wakeDesktop(URL, { background: true }, deps);
    expect(await handle.refocus).toEqual({ restored: true });
    expect(
      opens().filter((call) => call === 'open -b com.apple.Safari'),
    ).toHaveLength(2);
    expect(
      events.filter((event) => event === `show:${TOAST_DONE}`),
    ).toHaveLength(1);
  });

  it('stops watching a second after focus went back, so a later switch to Claude stays', async () => {
    const fronts = ['com.apple.Safari', CLAUDE];
    for (let index = 0; index < 15; index += 1) fronts.push('com.apple.Safari');
    fronts.push(CLAUDE);
    const { deps, opens } = harness({ fronts });
    const handle = await wakeDesktop(URL, { background: true }, deps);
    expect(await handle.refocus).toEqual({ restored: true });
    expect(
      opens().filter((call) => call === 'open -b com.apple.Safari'),
    ).toHaveLength(1);
  });

  it('goes back to the app the user moved to while the session was waking', async () => {
    const { deps, opens } = harness({
      fronts: [
        'com.apple.Safari',
        'com.apple.Terminal',
        CLAUDE,
        'com.apple.Terminal',
      ],
    });
    const handle = await wakeDesktop(URL, { background: true }, deps);
    expect(await handle.refocus).toEqual({ restored: true });
    expect(opens()).toEqual([`open -g ${URL}`, 'open -b com.apple.Terminal']);
  });

  it('does not switch apps when Claude was already in front', async () => {
    const { deps, events, opens } = harness({ fronts: [CLAUDE] });
    const handle = await wakeDesktop(URL, { background: true }, deps);
    expect(await handle.refocus).toEqual({ restored: false });
    expect(opens()).toEqual([`open -g ${URL}`]);
    expect(events.at(-1)).toBe(`show:${TOAST_DONE}`);
  });

  it('does not claim success when Claude never comes forward or the front app is unknown', async () => {
    for (const fronts of [['com.apple.Safari'], [null]]) {
      const { deps, events, opens } = harness({ fronts });
      const handle = await wakeDesktop(URL, { background: true }, deps);
      expect(await handle.refocus).toEqual({ restored: false });
      expect(opens()).toEqual([`open -g ${URL}`]);
      expect(events).toEqual([`show:${TOAST_WAKING}`, `hide:${TOAST_WAKING}`]);
    }
  });

  it("sends an overlapping wake back to the first one's app", async () => {
    const first = harness({
      fronts: ['com.apple.Safari', CLAUDE, 'com.apple.Safari'],
    });
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstHandle = await wakeDesktop(
      URL,
      { background: true },
      {
        ...first.deps,
        sleep: async (ms: number) => {
          await gate;
          await first.deps.sleep(ms);
        },
      },
    );
    const second = harness({ fronts: [CLAUDE, CLAUDE, 'com.apple.Safari'] });
    const secondHandle = await wakeDesktop(
      URL,
      { background: true },
      second.deps,
    );
    expect(await secondHandle.refocus).toEqual({ restored: true });
    expect(second.opens()).toContain('open -b com.apple.Safari');
    release();
    await firstHandle.refocus;
  });

  it('ignores a front app whose bundle id is not a plain identifier', async () => {
    const { deps, opens } = harness({ fronts: ['-a Calculator', CLAUDE] });
    const handle = await wakeDesktop(URL, { background: true }, deps);
    expect(await handle.refocus).toEqual({ restored: false });
    expect(opens()).toEqual([`open -g ${URL}`]);
  });

  it('throws and hides the toast when the link cannot be opened', async () => {
    const { deps, events } = harness({
      fronts: ['com.apple.Safari'],
      openCode: 1,
    });
    await expect(wakeDesktop(URL, { background: true }, deps)).rejects.toThrow(
      'open exited with code 1',
    );
    expect(events).toEqual([`show:${TOAST_WAKING}`, `hide:${TOAST_WAKING}`]);
  });

  it('opens in the foreground without toasts or a focus change', async () => {
    const { deps, events, opens } = harness({
      fronts: ['com.apple.Safari', CLAUDE],
    });
    const handle = await wakeDesktop(URL, { background: false }, deps);
    expect(await handle.refocus).toEqual({ restored: false });
    expect(opens()).toEqual([`open ${URL}`]);
    expect(events).toEqual([]);
  });
});
