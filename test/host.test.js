import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createTaskbarWidget } from '../dist/index.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, { timeoutMs = 1500, stepMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(stepMs);
  }
  assert.fail('waitFor timed out before condition became true');
}

/**
 * 构造一套可控的 Win11 宿主测试夹具（默认模拟 2560x1600 @ 1.5x 居中任务栏）。
 */
function createWin11Harness({ probeHandler, options = {} } = {}) {
  const screen = new EventEmitter();
  screen.getPrimaryDisplay = () => ({
    bounds: { x: 0, y: 0, width: 1707, height: 1067 },
    scaleFactor: 1.5,
  });
  screen.getDisplayMatching = () => screen.getPrimaryDisplay();

  let nextHwndId = 1000n;
  const createdWindows = [];
  const boundsCalls = [];
  const alignHistory = [];
  const logs = [];

  class FakeBrowserWindow extends EventEmitter {
    constructor() {
      super();
      this._hwnd = nextHwndId++;
      this._destroyed = false;
      this._visible = false;
      this._contentSize = [600, 48];
      this.webContents = new EventEmitter();
      this.webContents.isDestroyed = () => this._destroyed;
      this.webContents.send = () => {};
      createdWindows.push(this);
    }

    isDestroyed() {
      return this._destroyed;
    }

    setIgnoreMouseEvents() {}

    loadFile() {
      queueMicrotask(() => {
        if (!this._destroyed) this.webContents.emit('did-finish-load');
      });
    }

    isVisible() {
      return this._visible;
    }

    showInactive() {
      this._visible = true;
    }

    hide() {
      this._visible = false;
    }

    setContentSize(width, height) {
      this._contentSize = [width, height];
    }

    destroy() {
      if (this._destroyed) return;
      this._destroyed = true;
      this._visible = false;
      this.emit('closed');
    }
  }

  const PRIMARY_TRAY = 65896n;
  const SECONDARY_TRAY = 131792n;
  const NOTIFY_HWND = 66000n;

  const state = {
    activeTray: PRIMARY_TRAY,
    fullscreen: false,
    fingerprint: 'fp:1',
    taskbarAl: 1,
    lightTaskbar: false,
    metricsByTray: new Map([
      [
        PRIMARY_TRAY,
        {
          screenLeft: 0,
          screenTop: 1528,
          clientWidth: 2560,
          clientHeight: 72,
          vertical: false,
          dpiScale: 1.5,
        },
      ],
      [
        SECONDARY_TRAY,
        {
          screenLeft: 2560,
          screenTop: 1032,
          clientWidth: 1920,
          clientHeight: 48,
          vertical: false,
          dpiScale: 1,
        },
      ],
    ]),
    notifyRectByTray: new Map([
      [PRIMARY_TRAY, { left: 2148, top: 1528, right: 2560, bottom: 1600 }],
      [SECONDARY_TRAY, null],
    ]),
    windowRects: new Map(),
    probeCalls: 0,
  };

  const native = {
    getNativeHwnd: (win) => win._hwnd,
    findTaskbar: () => PRIMARY_TRAY,
    listTaskbars: () => [PRIMARY_TRAY, SECONDARY_TRAY],
    findTrayNotify: (tray) => (state.notifyRectByTray.get(tray) ? NOTIFY_HWND : null),
    getWindowMonitor: (hwnd) => {
      if (hwnd === PRIMARY_TRAY) return 1n;
      if (hwnd === SECONDARY_TRAY) return 2n;
      return state.activeTray === PRIMARY_TRAY ? 1n : 2n;
    },
    getMonitorRect: (tray) => {
      const m = state.metricsByTray.get(tray);
      if (!m) return null;
      return { left: m.screenLeft, top: 0, right: m.screenLeft + m.clientWidth, bottom: m.screenTop + m.clientHeight };
    },
    getTaskbarMetrics: (tray) => {
      const m = state.metricsByTray.get(tray);
      return m ? { ...m } : null;
    },
    getWindowRect: (hwnd) => {
      if (hwnd === NOTIFY_HWND) {
        return state.notifyRectByTray.get(state.activeTray) ?? null;
      }
      return state.windowRects.get(hwnd) ?? null;
    },
    getWindowParent: () => state.activeTray,
    getWindowAncestor: () => state.activeTray,
    getWindowStyleInfo: () => ({ child: true, popup: false, topmost: false }),
    embedWindow: () => true,
    setWindowBounds: (hwnd, bounds) => {
      const metrics = state.metricsByTray.get(state.activeTray);
      const prev = state.windowRects.get(hwnd) ?? {
        left: 0,
        top: metrics?.screenTop ?? 0,
        right: 600,
        bottom: (metrics?.screenTop ?? 0) + (metrics?.clientHeight ?? 72),
      };
      const width = Number.isFinite(bounds.width) ? bounds.width : prev.right - prev.left;
      const height = Number.isFinite(bounds.height) ? bounds.height : prev.bottom - prev.top;
      state.windowRects.set(hwnd, {
        left: (metrics?.screenLeft ?? 0) + bounds.x,
        top: (metrics?.screenTop ?? 0) + bounds.y,
        right: (metrics?.screenLeft ?? 0) + bounds.x + width,
        bottom: (metrics?.screenTop ?? 0) + bounds.y + height,
      });
      boundsCalls.push({
        hwnd: String(hwnd),
        tray: state.activeTray,
        trayId: String(state.activeTray),
        ...bounds,
        width,
        height,
      });
      return true;
    },
    assertTopChild: () => true,
    assertTopmost: () => true,
    hideWindow: () => true,
    isWindow: (hwnd) => {
      if (hwnd === PRIMARY_TRAY || hwnd === SECONDARY_TRAY) return true;
      const w = createdWindows.find((item) => item._hwnd === hwnd);
      return Boolean(w && !w._destroyed);
    },
    isWindowVisible: (hwnd) => {
      const w = createdWindows.find((item) => item._hwnd === hwnd);
      return Boolean(w && w._visible);
    },
    isWindowAbove: () => true,
    isFullscreenForeground: () => state.fullscreen,
    getTaskbarWindowsFingerprint: () => state.fingerprint,
    readSystemUsesLightTheme: () => state.lightTaskbar,
    readTaskbarAlignment: () => state.taskbarAl,
    getOsBuild: () => 29708,
    getNativeInitError: () => null,
  };

  const ownerWindow = {
    _hwnd: 500n,
    isDestroyed: () => false,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 760 }),
  };

  const widget = createTaskbarWidget({
    htmlPath: 'taskbar-lyrics.html',
    initialHasContent: true,
    pollIntervalMs: 30,
    fullscreenIntervalMs: 25,
    probeHeartbeatMs: 60000,
    probeDebounceMs: 15,
    minProbeIntervalMs: 20,
    fullscreenExitProbeDelayMs: 30,
    displayMetricsProbeDelayMs: 30,
    probeRetryDelaysMs: [20, 30],
    sideFlipConfirmDelayMs: 25,
    getOwnerWindow: () => ownerWindow,
    logger: (message, details) => logs.push({ message, details }),
    onStateChange: (next) => alignHistory.push(next.align),
    electron: { BrowserWindow: FakeBrowserWindow, screen },
    native,
    isLegacyWindows: () => false,
    platform: 'win32',
    probeTaskbar: async (args) => {
      state.probeCalls += 1;
      return probeHandler(state.probeCalls, args, state);
    },
    ...options,
  });

  return {
    widget,
    screen,
    state,
    PRIMARY_TRAY,
    SECONDARY_TRAY,
    boundsCalls,
    alignHistory,
    logs,
    createdWindows,
  };
}

const CENTERED_WIN11_BUTTONS = [
  { x: 930, y: 1532, w: 700, h: 64 }, // Start + Search + App icons centered
  { x: 2212, y: 1532, w: 348, h: 64 }, // System tray
];

const CROWDED_LEFT_WIN11_BUTTONS = [
  { x: 0, y: 1532, w: 1250, h: 64 }, // Left half occupied (e.g. mid-animation or many apps)
  { x: 2212, y: 1532, w: 348, h: 64 }, // System tray
];

test('fullscreen exit and transient empty probes keep left gap without sliding to the right', async () => {
  const responses = [
    { buttons: CENTERED_WIN11_BUTTONS, taskbarAl: 1, lightTaskbar: false, osBuild: 29708 },
    { buttons: [], taskbarAl: 1, lightTaskbar: false, osBuild: 29708 }, // transient empty after exit
    null, // transient UIA exception
    { buttons: CENTERED_WIN11_BUTTONS, taskbarAl: 1, lightTaskbar: false, osBuild: 29708 }, // recovered
  ];

  const h = createWin11Harness({
    probeHandler: (callIndex) => responses[Math.min(callIndex - 1, responses.length - 1)],
  });

  try {
    assert.equal(h.widget.enable(), true);
    await waitFor(() => h.widget.isVisible());

    assert.equal(h.widget.getState().align, 'start');
    assert.equal(h.boundsCalls.at(-1).x, 12);
    const probesBeforeFullscreen = h.state.probeCalls;

    // Enter fullscreen: widget hides, and neither fingerprint changes nor display metrics may run UIA probes
    h.state.fullscreen = true;
    await waitFor(() => !h.widget.isVisible());

    h.state.fingerprint = 'fp:2';
    h.screen.emit('display-metrics-changed');
    await sleep(90);
    assert.equal(
      h.state.probeCalls,
      probesBeforeFullscreen,
      'must not run UIA probes while fullscreen is active'
    );

    // Exit fullscreen: widget immediately returns to left gap and survives 2 transient empty probes
    h.state.fullscreen = false;
    await waitFor(() => h.widget.isVisible());
    assert.equal(h.boundsCalls.at(-1).x, 12);
    assert.equal(h.widget.getState().align, 'start');

    await waitFor(() => h.state.probeCalls >= 4);
    await sleep(40);

    // Never jumped to the right side or flipped alignment to 'end'
    assert.ok(
      h.boundsCalls.every((call) => call.x === 12),
      `expected all bounds to stay on left (x=12), got: ${h.boundsCalls.map((c) => c.x).join(',')}`
    );
    assert.equal(h.widget.getState().align, 'start');
  } finally {
    h.widget.dispose();
  }
});

test('screen switch hides during initial transient empty probe instead of flashing on right fallback', async () => {
  const SECONDARY_CENTERED_BUTTONS = [
    { x: 2560 + 700, y: 1036, w: 520, h: 40 },
    { x: 2560 + 1720, y: 1036, w: 200, h: 40 },
  ];

  let secondaryProbes = 0;
  const h = createWin11Harness({
    probeHandler: (_call, { taskbarHwnd }) => {
      if (taskbarHwnd === h.PRIMARY_TRAY) {
        return { buttons: CENTERED_WIN11_BUTTONS, taskbarAl: 1, lightTaskbar: false, osBuild: 29708 };
      }
      secondaryProbes += 1;
      if (secondaryProbes === 1) return null; // transient failure right after monitor switch
      return {
        buttons: SECONDARY_CENTERED_BUTTONS,
        taskbarAl: 1,
        lightTaskbar: false,
        osBuild: 29708,
      };
    },
  });

  try {
    assert.equal(h.widget.enable(), true);
    await waitFor(() => h.widget.isVisible());
    assert.equal(h.boundsCalls.at(-1).x, 12);

    // Switch target monitor -> triggers recreateWindow on SECONDARY_TRAY
    h.state.activeTray = h.SECONDARY_TRAY;
    h.screen.emit('display-metrics-changed');

    await waitFor(() => secondaryProbes >= 2 && h.widget.isVisible());
    await sleep(30);

    const secondaryBounds = h.boundsCalls.filter((call) => call.tray === h.SECONDARY_TRAY);
    assert.ok(secondaryBounds.length > 0);
    assert.ok(
      secondaryBounds.every((call) => call.x === 8),
      `secondary taskbar widget must appear directly on left (x=8), got: ${secondaryBounds.map((c) => c.x).join(',')}`
    );
    assert.equal(h.widget.getState().align, 'start');
  } finally {
    h.widget.dispose();
  }
});

test('persistent UIA failure with no prior gap enters tray fallback after bounded retries', async () => {
  const h = createWin11Harness({
    probeHandler: () => null,
  });

  try {
    assert.equal(h.widget.enable(), true);
    await waitFor(() => h.widget.isVisible());
    await sleep(80);

    // 1 initial attempt + 2 retries = 3 total attempts, then stops retrying
    assert.equal(h.state.probeCalls, 3);
    assert.equal(h.widget.getState().align, 'end');
    // 2148 (TrayNotifyWnd.left) - 600 (400*1.5) - 18 (12*1.5) = 1530
    assert.equal(h.boundsCalls.at(-1).x, 1530);
  } finally {
    h.widget.dispose();
  }
});

test('transient crowded-left probe does not flip to right, while persistent crowded-left switches with align=end', async () => {
  let mode = 'centered';
  const h = createWin11Harness({
    probeHandler: () => {
      if (mode === 'transient-once') {
        mode = 'centered';
        return { buttons: CROWDED_LEFT_WIN11_BUTTONS, taskbarAl: 1, lightTaskbar: false, osBuild: 29708 };
      }
      if (mode === 'crowded') {
        return { buttons: CROWDED_LEFT_WIN11_BUTTONS, taskbarAl: 1, lightTaskbar: false, osBuild: 29708 };
      }
      return { buttons: CENTERED_WIN11_BUTTONS, taskbarAl: 1, lightTaskbar: false, osBuild: 29708 };
    },
  });

  try {
    assert.equal(h.widget.enable(), true);
    await waitFor(() => h.widget.isVisible());
    assert.equal(h.boundsCalls.at(-1).x, 12);
    assert.equal(h.widget.getState().align, 'start');

    // 1) Single transient glitch: left blocked, right open -> confirmation probe recovers left, zero right jump
    mode = 'transient-once';
    const beforeGlitch = h.state.probeCalls;
    await h.widget.refresh();
    await waitFor(() => h.state.probeCalls >= beforeGlitch + 2);
    await sleep(30);

    assert.ok(
      h.boundsCalls.every((call) => call.x === 12),
      `transient flip must stay on left, got: ${h.boundsCalls.map((c) => c.x).join(',')}`
    );
    assert.equal(h.widget.getState().align, 'start');

    // 2) Genuine persistent crowded left -> 2 consecutive probes confirm switch to right with align='end'
    mode = 'crowded';
    const beforeCrowded = h.state.probeCalls;
    await h.widget.refresh();
    await waitFor(() => h.state.probeCalls >= beforeCrowded + 2 && h.widget.getState().align === 'end');

    const rightCall = h.boundsCalls.at(-1);
    assert.equal(h.widget.getState().align, 'end');
    // Right gap is [1250/1.5 .. 2212/1.5] = [833.33 .. 1474.67], docked right: (1474.67 - 8 - 400) * 1.5 = 1600
    assert.equal(rightCall.x, 1600);

    // 3) Left space reopens -> returns to left immediately on first probe
    mode = 'centered';
    await h.widget.refresh();
    assert.equal(h.widget.getState().align, 'start');
    assert.equal(h.boundsCalls.at(-1).x, 12);
  } finally {
    h.widget.dispose();
  }
});

test('in-flight probe discarded when metrics drift or fullscreen starts mid-probe', async () => {
  let releaseProbe = null;
  let scriptStep = 0;

  const h = createWin11Harness({
    probeHandler: () => {
      scriptStep += 1;
      if (scriptStep === 1) {
        return { buttons: CENTERED_WIN11_BUTTONS, taskbarAl: 1, lightTaskbar: false, osBuild: 29708 };
      }
      if (scriptStep === 2) {
        // Hold probe while fullscreen turns on
        return new Promise((resolve) => {
          releaseProbe = () => resolve(null);
        });
      }
      if (scriptStep === 3) {
        // Hold probe while taskbar screenLeft shifts mid-probe
        return new Promise((resolve) => {
          releaseProbe = () =>
            resolve({
              buttons: CROWDED_LEFT_WIN11_BUTTONS,
              taskbarAl: 1,
              lightTaskbar: false,
              osBuild: 29708,
            });
        });
      }
      return {
        buttons: CENTERED_WIN11_BUTTONS.map((b) => ({ ...b, x: b.x + 1920 })),
        taskbarAl: 1,
        lightTaskbar: false,
        osBuild: 29708,
      };
    },
  });

  try {
    assert.equal(h.widget.enable(), true);
    await waitFor(() => h.widget.isVisible());
    assert.equal(h.boundsCalls.at(-1).x, 12);

    // Part A: fullscreen activates while probe #2 is in-flight -> null result must not poison currentGap
    const p2 = h.widget.refresh();
    await waitFor(() => typeof releaseProbe === 'function');
    h.state.fullscreen = true;
    await waitFor(() => !h.widget.isVisible());
    const finishP2 = releaseProbe;
    releaseProbe = null;
    finishP2();
    await p2;

    // Exit fullscreen -> widget reappears immediately on left (x=12), not right fallback
    h.state.fullscreen = false;
    await waitFor(() => h.widget.isVisible());
    assert.equal(h.boundsCalls.at(-1).x, 12);
    assert.equal(h.widget.getState().align, 'start');

    // Part B: metrics shift mid-probe #3 -> stale probe is discarded and retried with new screenLeft
    await waitFor(() => typeof releaseProbe === 'function');
    h.state.metricsByTray.get(h.PRIMARY_TRAY).screenLeft = 1920;
    const finishP3 = releaseProbe;
    releaseProbe = null;
    finishP3();

    await waitFor(() => h.state.probeCalls >= 4);
    await sleep(30);
    assert.ok(h.boundsCalls.every((call) => call.x === 12));
    assert.equal(h.widget.getState().align, 'start');
  } finally {
    h.widget.dispose();
  }
});

test('offscreen and flyout buttons outside taskbar vertical band do not block left gap', async () => {
  const h = createWin11Harness({
    probeHandler: () => ({
      buttons: [
        ...CENTERED_WIN11_BUTTONS,
        { x: 0, y: -32000, w: 1500, h: 72 },
        { x: 0, y: 1200, w: 1500, h: 200 },
      ],
      taskbarAl: 1,
      lightTaskbar: false,
      osBuild: 29708,
    }),
  });

  try {
    assert.equal(h.widget.enable(), true);
    await waitFor(() => h.widget.isVisible());
    assert.equal(h.widget.getState().align, 'start');
    assert.equal(h.boundsCalls.at(-1).x, 12);
  } finally {
    h.widget.dispose();
  }
});

test('did-fail-load during initial enable cleans up timers and calls onEnableFailed', async () => {
  const failures = [];
  const h = createWin11Harness({
    probeHandler: () => ({ buttons: CENTERED_WIN11_BUTTONS, taskbarAl: 1, lightTaskbar: false, osBuild: 29708 }),
    options: {
      load: (win) => {
        queueMicrotask(() => {
          win.webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'file:///missing.html', true);
        });
      },
      onEnableFailed: (error, ctx) => failures.push({ error, ctx }),
    },
  });

  try {
    assert.equal(h.widget.enable({ notifyUser: true }), true);
    await waitFor(() => failures.length === 1);
    assert.match(failures[0].error.message, /ERR_FILE_NOT_FOUND/);
    assert.equal(failures[0].ctx.notifyUser, true);
    assert.equal(h.widget.isEnabled(), false);
    assert.equal(h.widget.isRunning(), false);
    assert.equal(h.widget.getWindow(), null);
  } finally {
    h.widget.dispose();
  }
});

test('legacy Win10 host aborts bounds update when taskbar metrics vanish and recalculates width in content reserve mode', async () => {
  const screen = new EventEmitter();
  screen.getPrimaryDisplay = () => ({
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    scaleFactor: 1,
  });
  screen.getDisplayMatching = () => screen.getPrimaryDisplay();

  const TRAY = 80001n;
  const REBAR = 80002n;
  const TASKLIST = 80003n;
  const NOTIFY = 80004n;
  let nextHwnd = 81000n;
  const created = [];
  const boundsCalls = [];
  let metricsAvailable = true;
  let rebarWidth = 350; // Narrow ReBar: max stable reserve leaves 0px for task list -> forces 'content' reserve mode
  let liveTaskListRect = { left: 200, top: 1040, right: 550, bottom: 1080 };

  class FakeLegacyWindow extends EventEmitter {
    constructor() {
      super();
      this._hwnd = nextHwnd++;
      this._destroyed = false;
      this._visible = false;
      this.webContents = new EventEmitter();
      this.webContents.isDestroyed = () => this._destroyed;
      this.webContents.send = () => {};
      created.push(this);
    }
    isDestroyed() { return this._destroyed; }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    loadFile() {
      queueMicrotask(() => {
        if (!this._destroyed) this.webContents.emit('did-finish-load');
      });
    }
    isVisible() { return this._visible; }
    showInactive() { this._visible = true; }
    hide() { this._visible = false; }
    setContentSize() {}
    destroy() {
      if (this._destroyed) return;
      this._destroyed = true;
      this._visible = false;
      this.emit('closed');
    }
  }

  const native = {
    getNativeHwnd: (w) => w._hwnd,
    findTaskbar: () => TRAY,
    listTaskbars: () => [TRAY],
    findTrayNotify: () => NOTIFY,
    findTaskbarContainer: () => REBAR,
    findTaskList: () => TASKLIST,
    getWindowMonitor: () => 1n,
    getMonitorRect: () => ({ left: 0, top: 0, right: 1920, bottom: 1080 }),
    getTaskbarMetrics: (hwnd) => {
      if (!metricsAvailable) return null;
      if (hwnd === TRAY) {
        return {
          screenLeft: 0,
          screenTop: 1040,
          clientWidth: 1920,
          clientHeight: 40,
          vertical: false,
          dpiScale: 1,
        };
      }
      if (hwnd === REBAR) {
        return {
          screenLeft: 200,
          screenTop: 1040,
          clientWidth: rebarWidth,
          clientHeight: 40,
          vertical: false,
          dpiScale: 1,
        };
      }
      return null;
    },
    getWindowRect: (hwnd) => {
      if (hwnd === TASKLIST) return { ...liveTaskListRect };
      if (hwnd === NOTIFY) return { left: 200 + rebarWidth, top: 1040, right: 1920, bottom: 1080 };
      return null;
    },
    moveWindow: (hwnd, rect) => {
      if (hwnd === TASKLIST) {
        liveTaskListRect = {
          left: 200 + rect.x,
          top: 1040 + rect.y,
          right: 200 + rect.x + rect.width,
          bottom: 1040 + rect.y + rect.height,
        };
      }
      return true;
    },
    getWindowParent: () => null,
    getWindowAncestor: () => null,
    getWindowStyleInfo: () => ({ child: false, popup: true, topmost: true }),
    embedWindow: () => true,
    setWindowBounds: (_hwnd, bounds) => {
      boundsCalls.push({ ...bounds });
      return true;
    },
    assertTopChild: () => true,
    assertTopmost: () => true,
    hideWindow: () => true,
    isWindow: (hwnd) => {
      if (hwnd === TRAY || hwnd === REBAR || hwnd === TASKLIST) return true;
      return created.some((w) => w._hwnd === hwnd && !w._destroyed);
    },
    isWindowVisible: (hwnd) => created.some((w) => w._hwnd === hwnd && w._visible),
    isWindowAbove: () => true,
    isFullscreenForeground: () => false,
    getTaskbarWindowsFingerprint: () => 'fp:1',
    readSystemUsesLightTheme: () => false,
    readTaskbarAlignment: () => 0,
    getOsBuild: () => 19045,
    getNativeInitError: () => null,
  };

  const widget = createTaskbarWidget({
    htmlPath: 'taskbar-lyrics.html',
    initialHasContent: true,
    initialWidthCss: 180,
    fixedLengthCss: 400,
    pollIntervalMs: 5000,
    fullscreenIntervalMs: 5000,
    electron: { BrowserWindow: FakeLegacyWindow, screen },
    native,
    isLegacyWindows: () => true,
    platform: 'win32',
    probeTaskbar: async () => null,
  });

  try {
    assert.equal(widget.enable(), true);
    await waitFor(() => widget.isVisible());
    const initialBounds = boundsCalls.at(-1);
    // Content width 180 + 2*12 padding = 204px (content reserve mode because 400px stable reserve did not fit)
    assert.equal(initialBounds.width, 204);
    assert.equal(initialBounds.y, 1040);

    // Changing content width in 'content' reserve mode must recalculate bounds instead of skipping
    widget.setContentWidth(210);
    await waitFor(() => boundsCalls.at(-1).width === 234);
    assert.equal(boundsCalls.at(-1).y, 1040);

    // When taskbar metrics temporarily vanish, applyWindowBounds must NOT teleport overlay to y=0
    const countBeforeMissing = boundsCalls.length;
    metricsAvailable = false;
    widget.setHasContent(true);
    await sleep(30);
    assert.equal(boundsCalls.length, countBeforeMissing);
    assert.ok(boundsCalls.every((b) => b.y === 1040));
  } finally {
    widget.dispose();
  }
});

test('vertical taskbar width change triggers widget recreation via metricsKey', async () => {
  const screen = new EventEmitter();
  screen.getPrimaryDisplay = () => ({
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    scaleFactor: 1,
  });
  screen.getDisplayMatching = () => screen.getPrimaryDisplay();

  const TRAY = 90001n;
  const REBAR = 90002n;
  const TASKLIST = 90003n;
  let nextHwnd = 91000n;
  let taskbarWidth = 62;
  const created = [];

  class FakeVerticalWindow extends EventEmitter {
    constructor() {
      super();
      this._hwnd = nextHwnd++;
      this._destroyed = false;
      this._visible = false;
      this.webContents = new EventEmitter();
      this.webContents.isDestroyed = () => this._destroyed;
      this.webContents.send = () => {};
      created.push(this);
    }
    isDestroyed() { return this._destroyed; }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    loadFile() {
      queueMicrotask(() => {
        if (!this._destroyed) this.webContents.emit('did-finish-load');
      });
    }
    isVisible() { return this._visible; }
    showInactive() { this._visible = true; }
    hide() { this._visible = false; }
    setContentSize() {}
    destroy() {
      if (this._destroyed) return;
      this._destroyed = true;
      this._visible = false;
      this.emit('closed');
    }
  }

  const native = {
    getNativeHwnd: (w) => w._hwnd,
    findTaskbar: () => TRAY,
    listTaskbars: () => [TRAY],
    findTrayNotify: () => null,
    findTaskbarContainer: () => REBAR,
    findTaskList: () => TASKLIST,
    getWindowMonitor: () => 1n,
    getMonitorRect: () => ({ left: 0, top: 0, right: 1920, bottom: 1080 }),
    getTaskbarMetrics: (hwnd) => {
      if (hwnd === TRAY) {
        return {
          screenLeft: 0,
          screenTop: 0,
          clientWidth: taskbarWidth,
          clientHeight: 1080,
          vertical: true,
          dpiScale: 1,
        };
      }
      if (hwnd === REBAR) {
        return {
          screenLeft: 0,
          screenTop: 48,
          clientWidth: taskbarWidth,
          clientHeight: 900,
          vertical: true,
          dpiScale: 1,
        };
      }
      return null;
    },
    getWindowRect: (hwnd) =>
      hwnd === TASKLIST ? { left: 0, top: 48, right: taskbarWidth, bottom: 948 } : null,
    moveWindow: () => true,
    getWindowParent: () => null,
    getWindowAncestor: () => null,
    getWindowStyleInfo: () => ({ child: false, popup: true, topmost: true }),
    embedWindow: () => true,
    setWindowBounds: () => true,
    assertTopChild: () => true,
    assertTopmost: () => true,
    hideWindow: () => true,
    isWindow: (hwnd) =>
      hwnd === TRAY || hwnd === REBAR || hwnd === TASKLIST || created.some((w) => w._hwnd === hwnd && !w._destroyed),
    isWindowVisible: (hwnd) => created.some((w) => w._hwnd === hwnd && w._visible),
    isWindowAbove: () => true,
    isFullscreenForeground: () => false,
    getTaskbarWindowsFingerprint: () => 'fp:1',
    readSystemUsesLightTheme: () => false,
    readTaskbarAlignment: () => 0,
    getOsBuild: () => 19045,
    getNativeInitError: () => null,
  };

  const widget = createTaskbarWidget({
    htmlPath: 'taskbar-lyrics.html',
    initialHasContent: true,
    pollIntervalMs: 25,
    fullscreenIntervalMs: 5000,
    metricsRecreateDelayMs: 30,
    electron: { BrowserWindow: FakeVerticalWindow, screen },
    native,
    isLegacyWindows: () => true,
    platform: 'win32',
    probeTaskbar: async () => null,
  });

  try {
    assert.equal(widget.enable(), true);
    await waitFor(() => widget.isVisible());
    assert.equal(created.length, 1);

    // Widen vertical taskbar from 62px to 100px while height (1080) and DPI (1) stay identical
    taskbarWidth = 100;
    await waitFor(() => created.length >= 2);
  } finally {
    widget.dispose();
  }
});
