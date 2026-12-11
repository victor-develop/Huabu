// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { execFile, spawn } from 'node:child_process';

export const TOAST_WAKING = 'Waking Up Session...';
export const TOAST_DONE = 'Session reactivated.';

const CLAUDE_BUNDLE_ID = 'com.anthropic.claudefordesktop';
const BUNDLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
// Long enough for a Claude app that has to start first.
const WATCH_MS = 15_000;
const POLL_MS = 100;
// After focus went back, Claude is only watched this much longer: a later
// switch to Claude is the user's own.
const SETTLE_MS = 1_000;
const DONE_TOAST_SECONDS = 1.6;

// A borderless panel at the top of the main screen. It never becomes key and
// ignores the mouse, so showing it does not move focus.
const TOAST_SCRIPT = `
ObjC.import('Cocoa');
function run(argv) {
  const text = String(argv[0] || '');
  const seconds = Math.min(Math.max(parseFloat(argv[1]) || 1.6, 0.2), 30);
  const app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  const font = $.NSFont.systemFontOfSizeWeight(13, 0.3);
  const attrs = $.NSDictionary.dictionaryWithObjectForKey(font, $.NSFontAttributeName);
  const size = $.NSString.alloc.initWithUTF8String(text).sizeWithAttributes(attrs);
  const w = Math.ceil(size.width) + 36, h = 34;
  const screen = $.NSScreen.mainScreen.visibleFrame;
  const x = screen.origin.x + (screen.size.width - w) / 2;
  const y = screen.origin.y + screen.size.height - h - 12;
  const panel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer(
    $.NSMakeRect(x, y, w, h), 128, 2, false);
  panel.setLevel(25);
  panel.setOpaque(false);
  panel.setBackgroundColor($.NSColor.clearColor);
  panel.setHasShadow(true);
  panel.setIgnoresMouseEvents(true);
  panel.setCollectionBehavior(1 | 16 | 256);
  const box = $.NSBox.alloc.initWithFrame($.NSMakeRect(0, 0, w, h));
  box.setBoxType(4);
  box.setCornerRadius(h / 2);
  box.setBorderWidth(0);
  box.setFillColor($.NSColor.colorWithCalibratedWhiteAlpha(0.12, 0.92));
  const label = $.NSTextField.labelWithString(text);
  label.setFont(font);
  label.setTextColor($.NSColor.whiteColor);
  label.setAlignment(1);
  label.setFrame($.NSMakeRect(0, (h - size.height) / 2 - 1, w, Math.ceil(size.height) + 2));
  box.addSubview(label);
  panel.setContentView(box);
  panel.orderFrontRegardless;
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(seconds));
  panel.close;
}
`;

export interface ExecOutcome {
  code: number | null;
  stdout: string;
}

export interface WakeDeps {
  /** Runs a command without a shell; never rejects. */
  exec?: (command: string, args: readonly string[]) => Promise<ExecOutcome>;
  /** Shows a toast for `seconds`; the returned function hides it early. */
  toast?: (text: string, seconds: number) => () => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface WakeHandle {
  /** Settles when focus has been handed back and the toasts are done; never rejects. */
  refocus: Promise<{ restored: boolean }>;
}

const defaultExec = (
  command: string,
  args: readonly string[],
): Promise<ExecOutcome> =>
  new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { timeout: 15_000, encoding: 'utf8' },
      (error, stdout) => {
        const code = error
          ? typeof error.code === 'number'
            ? error.code
            : null
          : 0;
        resolve({ code, stdout: String(stdout) });
      },
    );
  });

function defaultToast(text: string, seconds: number): () => void {
  try {
    const child = spawn(
      'osascript',
      ['-l', 'JavaScript', '-e', TOAST_SCRIPT, text, String(seconds)],
      { stdio: 'ignore' },
    );
    child.on('error', () => undefined);
    child.unref();
    return () => {
      child.kill();
    };
  } catch {
    return () => undefined;
  }
}

let activeTarget: string | null = null;
let activeWatches = 0;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Bundle id of the frontmost app, or null when it cannot be read. */
async function frontBundleId(
  exec: NonNullable<WakeDeps['exec']>,
): Promise<string | null> {
  const front = await exec('lsappinfo', ['front']);
  const asn = /ASN:[0-9A-Fa-fx-]+:/.exec(front.stdout)?.[0];
  if (front.code !== 0 || !asn) return null;
  const info = await exec('lsappinfo', ['info', '-only', 'bundleid', asn]);
  const id = /(?:bundleID|"CFBundleIdentifier")="([^"]+)"/.exec(
    info.stdout,
  )?.[1];
  return info.code === 0 && id && BUNDLE_ID_PATTERN.test(id) ? id : null;
}

/**
 * Opens a `claude://` link on macOS. The Claude app brings itself to the front
 * when it handles the link, whatever `open -g` asks for, so with `background`
 * the app that was in front is activated again as soon as Claude takes over,
 * with a toast before and after. Throws when the link cannot be opened; what
 * happens after that never fails the wake.
 */
export async function wakeDesktop(
  url: string,
  options: { background: boolean },
  deps: WakeDeps = {},
): Promise<WakeHandle> {
  const exec = deps.exec ?? defaultExec;
  const toast = deps.toast ?? defaultToast;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;

  if (!options.background) {
    const opened = await exec('open', [url]);
    if (opened.code !== 0) {
      throw new Error(`open exited with code ${String(opened.code)}`);
    }
    return { refocus: Promise.resolve({ restored: false }) };
  }

  const sampled = await frontBundleId(exec).catch(() => null);
  // A wake that overlaps another one may sample Claude while it is in front
  // only because of that other wake: go back to where that one is going.
  const claudeWasFront = sampled === CLAUDE_BUNDLE_ID && activeWatches === 0;
  let target = sampled === CLAUDE_BUNDLE_ID ? activeTarget : sampled;
  const hideWaking = toast(TOAST_WAKING, WATCH_MS / 1000 + 1);
  const opened = await exec('open', ['-g', url]);
  if (opened.code !== 0) {
    hideWaking();
    throw new Error(`open exited with code ${String(opened.code)}`);
  }

  const watch = async (): Promise<{ restored: boolean }> => {
    let restored = false;
    if (claudeWasFront) {
      hideWaking();
      toast(TOAST_DONE, DONE_TOAST_SECONDS);
      return { restored };
    }
    let deadline = now() + WATCH_MS;
    while (now() < deadline) {
      const front = await frontBundleId(exec);
      if (front === CLAUDE_BUNDLE_ID) {
        if (!target) break;
        const back = await exec('open', ['-b', target]);
        if (back.code !== 0) break;
        if (!restored) {
          restored = true;
          deadline = now() + SETTLE_MS;
          hideWaking();
          toast(TOAST_DONE, DONE_TOAST_SECONDS);
        }
      } else if (front !== null) {
        // The user moved on: that is where focus goes back to.
        target = front;
      }
      activeTarget = target;
      await sleep(POLL_MS);
    }
    // Claude never came forward: nothing was reactivated as far as we saw.
    if (!restored) hideWaking();
    return { restored };
  };

  activeTarget = target;
  activeWatches += 1;
  const release = (): void => {
    activeWatches -= 1;
    if (activeWatches === 0) activeTarget = null;
  };
  return {
    refocus: watch()
      .catch(() => {
        hideWaking();
        return { restored: false };
      })
      .finally(release),
  };
}
