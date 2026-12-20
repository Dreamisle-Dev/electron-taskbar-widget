/**
 * Electron Windows 10/11 任务栏组件宿主控制器。
 *
 * 负责透明无框 `BrowserWindow` 的完整生命周期与任务栏协同：
 * - 按主窗口所在显示器解析目标任务栏（支持 Windows 11 副屏 `Shell_SecondaryTrayWnd`）；
 * - 初始窗口按显示器尺寸创建，规避 Chromium 透明合成 surface 在 `SetParent` 后「只缩不涨」的限制；
 * - Windows 11 采用 UIA 空档探测 + 托盘左侧兜底 + `WS_CHILD` 周期置顶；
 * - Windows 10 采用经典任务列表压缩 + 顶层 topmost `WS_POPUP` overlay，停用或无内容时恢复任务列表；
 * - 内置巡检：Explorer 重启自恢复、跨屏跟随、DPI/高度变化防抖重建、按显示器前台全屏自动隐藏、
 *   系统浅色主题与任务栏对齐变更响应、应用窗口指纹防抖重测。
 */

import { createRequire } from 'node:module';
import * as defaultWin32 from './win32.js';
import type { Bounds, TaskbarMetrics } from './win32.js';
import {
  clampWindowWidth,
  DOCK_MARGIN_CSS,
  filterButtonsInTaskbarBand,
  FIXED_STRIP_CSS,
  isGapCompatibleWithMetrics,
  selectGap,
  shouldCoalesceProbe,
  shouldShow,
  sideFor,
  WINDOW_PADDING_CSS,
  type GapRange,
} from './layout.js';
import {
  createLegacyLayoutController,
  isLegacyWindows as defaultIsLegacyWindows,
} from './legacy-layout.js';
import { probeTaskbar as defaultProbeTaskbar, type ProbeResult } from './gap-probe.js';

export interface TaskbarWidgetState {
  enabled: boolean;
  running: boolean;
  visible: boolean;
  vertical: boolean;
  align: 'start' | 'end';
  lightTaskbar: boolean;
  legacy: boolean;
  fullscreen: boolean;
}

export interface CreateTaskbarWidgetOptions {
  htmlPath?: string | null;
  load?: ((win: unknown) => void) | null;
  preload?: string;
  webPreferences?: Record<string, unknown>;
  ignoreMouseEvents?: boolean;
  fixedLengthCss?: number | null;
  initialWidthCss?: number;
  fallbackMarginCss?: number;
  recreateDelayMs?: number;
  pollIntervalMs?: number;
  fullscreenIntervalMs?: number;
  probeHeartbeatMs?: number;
  probeDebounceMs?: number;
  minProbeIntervalMs?: number;
  metricsRecreateDelayMs?: number;
  fullscreenExitProbeDelayMs?: number;
  displayMetricsProbeDelayMs?: number;
  probeRetryDelaysMs?: readonly number[];
  sideFlipConfirmDelayMs?: number;
  initialHasContent?: boolean;
  getOwnerWindow?: (() => unknown | null) | null;
  hardenWindow?: ((webContents: unknown, htmlPath: string | null) => void) | null;
  logger?: ((message: string, details?: Record<string, unknown> | null) => void) | null;
  onEmbedded?: ((ctx: { win: unknown; state: TaskbarWidgetState }) => void) | null;
  onStateChange?: ((state: TaskbarWidgetState) => void) | null;
  onEnableFailed?: ((error: Error, ctx: { notifyUser: boolean }) => void) | null;
  electron?: { BrowserWindow: unknown; screen: unknown } | null;
  native?: Record<string, unknown> | null;
  probeTaskbar?:
    | ((options?: { taskbarHwnd?: number | bigint; timeoutMs?: number }) => Promise<ProbeResult | null>)
    | null;
  isLegacyWindows?: (() => boolean) | null;
  platform?: NodeJS.Platform;
}

export interface TaskbarWidgetHost {
  enable(options?: { notifyUser?: boolean }): boolean;
  disable(): void;
  dispose(): void;
  isEnabled(): boolean;
  isRunning(): boolean;
  isVisible(): boolean;
  getWindow(): unknown | null;
  getState(): TaskbarWidgetState;
  setHasContent(value: boolean): void;
  setContentWidth(px: number): void;
  send(channel: string, payload?: unknown): void;
  refresh(): Promise<boolean>;
}

interface ElectronWebContentsLike {
  isDestroyed(): boolean;
  send(channel: string, payload?: unknown): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
}

interface ElectronBrowserWindowLike {
  webContents: ElectronWebContentsLike;
  isDestroyed(): boolean;
  setIgnoreMouseEvents(ignore: boolean): void;
  setAlwaysOnTop(flag: boolean, level?: string): void;
  loadFile(filePath: string): void;
  isVisible(): boolean;
  showInactive(): void;
  hide(): void;
  setContentSize(width: number, height: number): void;
  destroy(): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
}

interface ElectronBrowserWindowConstructor {
  new (options: Record<string, unknown>): ElectronBrowserWindowLike;
}

interface ElectronDisplayLike {
  bounds: Bounds;
  scaleFactor: number;
}

interface ElectronScreenLike {
  getPrimaryDisplay(): ElectronDisplayLike;
  getDisplayMatching(rect: Bounds): ElectronDisplayLike;
  on(event: string, listener: () => void): void;
  removeListener(event: string, listener: () => void): void;
}

interface ElectronApiLike {
  BrowserWindow: ElectronBrowserWindowConstructor;
  screen: ElectronScreenLike;
}

interface OwnerWindowLike {
  isDestroyed(): boolean;
  getBounds(): Bounds;
}

type Win32Bindings = typeof defaultWin32;

interface LegacyGapState {
  side: 'right';
  legacy: true;
  bounds: Bounds;
}

interface ModernGapState {
  side: 'left' | 'right';
  legacy?: false;
  gap: GapRange;
  dpi: number;
  height: number;
  taskbarWidthPx: number;
}

type CurrentGapState = LegacyGapState | ModernGapState;

const require = createRequire(import.meta.url);

const DEFAULT_FALLBACK_MARGIN_CSS = 12;
const DEFAULT_RECREATE_DELAY_MS = 1000;
const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_FULLSCREEN_INTERVAL_MS = 1000;
const DEFAULT_PROBE_HEARTBEAT_MS = 60000;
const DEFAULT_PROBE_DEBOUNCE_MS = 500;
const DEFAULT_MIN_PROBE_INTERVAL_MS = 5000;
const DEFAULT_METRICS_RECREATE_DELAY_MS = 1200;
const DEFAULT_FULLSCREEN_EXIT_PROBE_DELAY_MS = 500;
const DEFAULT_DISPLAY_METRICS_PROBE_DELAY_MS = 450;
const DEFAULT_PROBE_RETRY_DELAYS_MS: readonly number[] = [350, 700];
const DEFAULT_SIDE_FLIP_CONFIRM_DELAY_MS = 400;
const MAX_METRICS_DRIFT_RETRIES = 2;

function resolveElectron(
  injected: { BrowserWindow: unknown; screen: unknown } | null
): ElectronApiLike | null {
  if (injected) return injected as ElectronApiLike;
  try {
    return require('electron') as ElectronApiLike;
  } catch {
    return null;
  }
}

/**
 * 创建一个挂接到 Windows 10/11 任务栏的 Electron 组件宿主实例。
 */
export function createTaskbarWidget(options: CreateTaskbarWidgetOptions = {}): TaskbarWidgetHost {
  const {
    htmlPath = null,
    load = null,
    preload = undefined,
    webPreferences = {},
    ignoreMouseEvents = true,
    fixedLengthCss = FIXED_STRIP_CSS,
    initialWidthCss = 300,
    fallbackMarginCss = DEFAULT_FALLBACK_MARGIN_CSS,
    recreateDelayMs = DEFAULT_RECREATE_DELAY_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    fullscreenIntervalMs = DEFAULT_FULLSCREEN_INTERVAL_MS,
    probeHeartbeatMs = DEFAULT_PROBE_HEARTBEAT_MS,
    probeDebounceMs = DEFAULT_PROBE_DEBOUNCE_MS,
    minProbeIntervalMs = DEFAULT_MIN_PROBE_INTERVAL_MS,
    metricsRecreateDelayMs = DEFAULT_METRICS_RECREATE_DELAY_MS,
    fullscreenExitProbeDelayMs = DEFAULT_FULLSCREEN_EXIT_PROBE_DELAY_MS,
    displayMetricsProbeDelayMs = DEFAULT_DISPLAY_METRICS_PROBE_DELAY_MS,
    probeRetryDelaysMs = DEFAULT_PROBE_RETRY_DELAYS_MS,
    sideFlipConfirmDelayMs = DEFAULT_SIDE_FLIP_CONFIRM_DELAY_MS,
    initialHasContent = false,
    getOwnerWindow = null,
    hardenWindow = null,
    logger = null,
    onEmbedded = null,
    onStateChange = null,
    onEnableFailed = null,
    electron: injectedElectron = null,
    native: injectedNative = null,
    probeTaskbar: injectedProbeTaskbar = null,
    isLegacyWindows: injectedIsLegacyWindows = null,
    platform = process.platform,
  } = options;

  const win32: Win32Bindings = injectedNative
    ? { ...defaultWin32, ...(injectedNative as Partial<Win32Bindings>) }
    : defaultWin32;

  const {
    assertTopChild,
    assertTopmost,
    embedWindow,
    findTaskbar,
    findTrayNotify,
    getMonitorRect,
    getNativeHwnd,
    getNativeInitError,
    getOsBuild,
    getTaskbarMetrics,
    getTaskbarWindowsFingerprint,
    getWindowAncestor,
    getWindowMonitor,
    getWindowParent,
    getWindowRect,
    getWindowStyleInfo,
    hideWindow,
    isFullscreenForeground,
    isWindow,
    isWindowAbove,
    isWindowVisible,
    listTaskbars,
    readSystemUsesLightTheme,
    readTaskbarAlignment,
    setWindowBounds,
  } = win32;

  const probeTaskbar =
    typeof injectedProbeTaskbar === 'function' ? injectedProbeTaskbar : defaultProbeTaskbar;
  const isLegacyWindows =
    typeof injectedIsLegacyWindows === 'function'
      ? injectedIsLegacyWindows
      : defaultIsLegacyWindows;
  const retryDelaysMs = Array.isArray(probeRetryDelaysMs)
    ? probeRetryDelaysMs.filter((ms) => Number.isFinite(ms) && ms >= 0)
    : DEFAULT_PROBE_RETRY_DELAYS_MS;

  const fixedStripCss =
    typeof fixedLengthCss === 'number' && Number.isFinite(fixedLengthCss) && fixedLengthCss > 0
      ? fixedLengthCss
      : 0;

  const log = (message: string, details: Record<string, unknown> | null = null): void => {
    if (typeof logger === 'function') logger(message, details);
  };

  const legacyLayout = createLegacyLayoutController({
    logger: log,
    fixedStripCss,
    native: injectedNative,
  });

  // 运行时窗口与布局状态
  let win: ElectronBrowserWindowLike | null = null;
  let hwnd: bigint | null = null;
  let trayHwnd: bigint | null = null;
  let enabled = false;
  let visible = false;
  let fullscreen = false;
  let hasContent = Boolean(initialHasContent);
  let widthCss = Math.max(1, Number(initialWidthCss) || 300);
  let currentGap: CurrentGapState | null = null;
  let fallbackMetrics: TaskbarMetrics | null = null;
  let lastWindowKey: string | null = null;
  let lastContentSizeKey: string | null = null;
  let lightTaskbar: boolean | null = null;
  let verticalTaskbar = false;
  let fixedAlign: 'start' | 'end' = 'end';

  // 巡检与探测调度状态
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let fullscreenTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let probeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let probeRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let probeInFlight: Promise<boolean> | null = null;
  let probeInFlightKey: string | null = null;
  let probeRerunRequested = false;
  let lastProbeAt = 0;
  let emptyProbeCount = 0;
  let oppositeSideProbeCount = 0;
  let noGapProbeCount = 0;
  let metricsDriftRetryCount = 0;
  let lastLayoutLogKey: string | null = null;
  let lastFingerprint: string | null = null;
  let lastLightTheme: boolean | null = null;
  let lastAlignment: number | null = null;

  let recreateTimer: ReturnType<typeof setTimeout> | null = null;
  let metricsRecreateTimer: ReturnType<typeof setTimeout> | null = null;
  let lastTaskbarMetrics: string | null = null;

  function getElectronApi(): ElectronApiLike {
    const api = resolveElectron(injectedElectron);
    if (!api?.BrowserWindow || !api?.screen) {
      throw new Error('Electron BrowserWindow/screen APIs are unavailable in this runtime');
    }
    return api;
  }

  function isWindowAlive(window: ElectronBrowserWindowLike | null): window is ElectronBrowserWindowLike {
    return window !== null && !window.isDestroyed() && !window.webContents.isDestroyed();
  }

  function widgetWindowAlive(): boolean {
    return isWindowAlive(win) && hwnd !== null && isWindow(hwnd);
  }

  function defaultLightTaskbar(): boolean {
    return readSystemUsesLightTheme() ?? !isLegacyWindows();
  }

  function getState(): TaskbarWidgetState {
    return {
      enabled,
      running: platform === 'win32' && enabled && isWindowAlive(win),
      visible,
      vertical: verticalTaskbar,
      align: fixedAlign,
      lightTaskbar: lightTaskbar ?? defaultLightTaskbar(),
      legacy: isLegacyWindows(),
      fullscreen,
    };
  }

  function resetProbeTransientState(): void {
    if (probeRetryTimer !== null) clearTimeout(probeRetryTimer);
    probeRetryTimer = null;
    emptyProbeCount = 0;
    oppositeSideProbeCount = 0;
    noGapProbeCount = 0;
    metricsDriftRetryCount = 0;
  }

  function sameMetricsGeometry(a: TaskbarMetrics | null, b: TaskbarMetrics | null): boolean {
    if (!a || !b) return false;
    return (
      a.screenLeft === b.screenLeft &&
      a.screenTop === b.screenTop &&
      a.clientWidth === b.clientWidth &&
      a.clientHeight === b.clientHeight &&
      (a.dpiScale || 1) === (b.dpiScale || 1)
    );
  }

  function logLayoutState(
    key: string,
    message: string,
    details: Record<string, unknown> | null = null
  ): void {
    if (key === lastLayoutLogKey) return;
    lastLayoutLogKey = key;
    log(message, details);
  }

  function scheduleRetryProbe(delayMs: number): void {
    if (!enabled || fullscreen || !hwnd || !trayHwnd) return;
    if (probeRetryTimer !== null) clearTimeout(probeRetryTimer);
    const wait = Math.max(0, Number(delayMs) || 0);
    probeRetryTimer = setTimeout(() => {
      probeRetryTimer = null;
      if (!enabled || fullscreen || !hwnd || !trayHwnd) return;
      probeAndApply();
    }, wait);
  }

  function notifyStateChange(): void {
    if (typeof onStateChange === 'function') onStateChange(getState());
  }

  function setLightTaskbar(value: boolean): void {
    const next = value !== false;
    if (lightTaskbar === next) return;
    lightTaskbar = next;
    notifyStateChange();
  }

  function setAlign(next: 'start' | 'end'): void {
    const value: 'start' | 'end' = next === 'start' ? 'start' : 'end';
    if (value === fixedAlign) return;
    fixedAlign = value;
    notifyStateChange();
  }

  function send(channel: string, payload?: unknown): void {
    if (!isWindowAlive(win)) return;
    win.webContents.send(channel, payload);
  }

  /**
   * 同步更新窗口内容区尺寸与原生位置：
   * 1. 先以 CSS 像素调用 `win.setContentSize` 保证 WebContents 视口尺寸正确；
   * 2. 读回实际原生矩形（吸收无框窗口可能存在的不可见边框）；
   * 3. 用 `SetWindowPos` 摆回目标坐标（Win10 顶层 overlay 用屏幕坐标，Win11 子窗口用父客户区坐标）。
   */
  function applyWindowBounds(base: Bounds, dpi: number, force: boolean): boolean {
    if (!isWindowAlive(win)) return false;
    const scale = Number.isFinite(dpi) && dpi > 0 ? dpi : 1;
    const contentWidth = Math.max(1, Math.round(base.width / scale));
    const contentHeight = Math.max(1, Math.round(base.height / scale));
    const legacy = isLegacyWindows();
    const taskbarMetrics = legacy && trayHwnd ? getTaskbarMetrics(trayHwnd) : null;
    if (legacy && !taskbarMetrics) return false;
    const x = base.x + (taskbarMetrics ? taskbarMetrics.screenLeft : 0);
    const y = base.y + (taskbarMetrics ? taskbarMetrics.screenTop : 0);
    const sizeKey = `${scale}:${contentWidth}x${contentHeight}`;
    const key = `${sizeKey}@${x},${y}`;
    if (!force && key === lastWindowKey) return true;

    const needsResize = force || sizeKey !== lastContentSizeKey;
    if (!needsResize) {
      if (!setWindowBounds(hwnd, { x, y })) return false;
      lastWindowKey = key;
      return true;
    }

    let nativeRect = null;
    try {
      win.setContentSize(contentWidth, contentHeight);
      nativeRect = getWindowRect(hwnd);
    } catch {
      // setContentSize 失败时退回纯原生尺寸
    }

    const next: Bounds = {
      x,
      y,
      width: nativeRect ? Math.max(1, nativeRect.right - nativeRect.left) : base.width,
      height: nativeRect ? Math.max(1, nativeRect.bottom - nativeRect.top) : base.height,
    };
    if (!setWindowBounds(hwnd, next)) return false;

    lastContentSizeKey = sizeKey;
    lastWindowKey = key;
    return true;
  }

  function metricsKey(metrics: TaskbarMetrics | null): string | null {
    if (!metrics) return null;
    const vertical = metrics.vertical === true || metrics.clientHeight > metrics.clientWidth;
    // 横排任务栏追踪高度与缩放比，竖排任务栏追踪宽度（厚度）与缩放比；方向切换时也需重建窗口。
    return vertical
      ? `v:${metrics.clientWidth}@${metrics.dpiScale}`
      : `h:${metrics.clientHeight}@${metrics.dpiScale}`;
  }

  function scheduleMetricsRecreate(): void {
    if (!enabled || !trayHwnd || metricsRecreateTimer) return;
    metricsRecreateTimer = setTimeout(() => {
      metricsRecreateTimer = null;
      if (!enabled || !trayHwnd || !isWindow(trayHwnd)) return;

      const next = metricsKey(getTaskbarMetrics(trayHwnd));
      if (!next) return;
      if (!lastTaskbarMetrics) {
        lastTaskbarMetrics = next;
        return;
      }
      if (next === lastTaskbarMetrics) return;

      log('taskbar metrics changed; recreating the widget', {
        from: lastTaskbarMetrics,
        to: next,
      });
      lastTaskbarMetrics = next;
      recreateWindow();
    }, metricsRecreateDelayMs);
  }

  function primaryDisplayBounds(): Bounds {
    const { screen } = getElectronApi();
    const display = screen.getPrimaryDisplay();
    // 宽高使用 floor，避免非整数缩放（如 150%）下 DIP 取整回乘多出 1px 导致全屏漏判。
    return {
      x: Math.round(display.bounds.x * display.scaleFactor),
      y: Math.round(display.bounds.y * display.scaleFactor),
      width: Math.floor(display.bounds.width * display.scaleFactor),
      height: Math.floor(display.bounds.height * display.scaleFactor),
    };
  }

  function ownerWindowHwnd(): bigint | null {
    if (typeof getOwnerWindow !== 'function') return null;
    const owner = getOwnerWindow() as OwnerWindowLike | null;
    if (!owner || owner.isDestroyed()) return null;
    return getNativeHwnd(owner);
  }

  function resolveTargetTaskbar(): bigint | null {
    const ownerHwnd = ownerWindowHwnd();
    if (ownerHwnd) {
      const monitor = getWindowMonitor(ownerHwnd);
      if (monitor) {
        for (const taskbar of listTaskbars()) {
          if (getWindowMonitor(taskbar) === monitor) return taskbar;
        }
      }
    }
    return findTaskbar();
  }

  function targetMonitorBounds(): Bounds {
    const rect = trayHwnd ? getMonitorRect(trayHwnd) : null;
    if (rect) {
      return {
        x: rect.left,
        y: rect.top,
        width: rect.right - rect.left,
        height: rect.bottom - rect.top,
      };
    }
    return primaryDisplayBounds();
  }

  function targetTaskbarChanged(): boolean {
    if (!enabled || !trayHwnd) return false;
    const next = resolveTargetTaskbar();
    if (!next || next === trayHwnd) return false;

    log('taskbar target changed; recreating the widget', {
      from: String(trayHwnd),
      to: String(next),
    });
    legacyLayout.reset();
    trayHwnd = next;
    recreateWindow();
    return true;
  }

  function refreshFullscreen(): void {
    if (!enabled) return;

    let next = false;
    try {
      next = isFullscreenForeground({ trayHwnd, ownHwnd: hwnd, bounds: targetMonitorBounds() });
    } catch (error) {
      log('fullscreen detection failed', {
        message: error instanceof Error ? error.message : String(error),
      });
    }

    if (next === fullscreen) return;
    fullscreen = next;

    if (fullscreen) {
      if (!isLegacyWindows() || !legacyLayout.isUsable()) {
        if (probeDebounceTimer !== null) clearTimeout(probeDebounceTimer);
        probeDebounceTimer = null;
        resetProbeTransientState();
      }
      updateVisibility();
      return;
    }

    if (!isLegacyWindows() && currentGap && trayHwnd) {
      const liveMetrics = getTaskbarMetrics(trayHwnd);
      if (!isGapCompatibleWithMetrics(currentGap, liveMetrics)) {
        currentGap = null;
      }
    }
    updateVisibility();

    if (enabled && hasContent) {
      if (isLegacyWindows() && legacyLayout.isUsable()) {
        probeAndApply();
      } else {
        // 退出全屏瞬间 Windows 11 任务栏仍在恢复 XAML 布局，等待短暂稳定后再重测。
        scheduleRetryProbe(fullscreenExitProbeDelayMs);
      }
    }
  }

  function computeWantVisible(): boolean {
    return shouldShow({
      enabled,
      hasContent,
      fullscreen,
      hasGap: !!currentGap,
      hasFallback: !!fallbackMetrics,
      windowAlive: widgetWindowAlive(),
    });
  }

  function ensureLegacyTopmost(forceRaise = false): void {
    if (!isLegacyWindows() || !isWindowAlive(win) || !hwnd) return;
    const needsTopmostFlag = getWindowStyleInfo(hwnd)?.topmost !== true;
    if (needsTopmostFlag) {
      try {
        win.setAlwaysOnTop(true, 'screen-saver');
      } catch {
        try {
          win.setAlwaysOnTop(true);
        } catch {
          // 下一轮可见性同步会重试
        }
      }
    }
    // 即使 WS_EX_TOPMOST 仍为真，点击任务栏或压缩任务列表也可能让 Shell_TrayWnd 升到歌词窗上方；
    // 仅在确实掉到任务栏下方或刚移动任务列表时才提升，既防遮挡又避免周期性闪烁。
    const behindTaskbar = Boolean(trayHwnd && !isWindowAbove(hwnd, trayHwnd));
    if (forceRaise || needsTopmostFlag || behindTaskbar) {
      assertTopmost(hwnd);
    }
  }

  function effectiveDesiredWidthCss(): number {
    if (fixedStripCss > 0) return Math.max(1, fixedStripCss - 2 * WINDOW_PADDING_CSS);
    return widthCss;
  }

  function applyFallbackPosition(metrics: TaskbarMetrics, force: boolean): boolean {
    const dpi = metrics.dpiScale || 1;
    const taskbarWidthCss = metrics.clientWidth / dpi;
    const desiredWidthCss = clampWindowWidth({
      contentWidthCss: effectiveDesiredWidthCss(),
      gapWidthCss: 99999,
    });
    const windowWidthCss = Math.min(desiredWidthCss, taskbarWidthCss - 2 * fallbackMarginCss);
    if (windowWidthCss <= 0) return false;
    const widthPx = Math.round(windowWidthCss * dpi);
    const notifyRect = getWindowRect(findTrayNotify(trayHwnd));
    const rawX = notifyRect
      ? notifyRect.left - metrics.screenLeft - widthPx - Math.round(fallbackMarginCss * dpi)
      : metrics.clientWidth - widthPx - Math.round(fallbackMarginCss * dpi);
    const x = Math.min(Math.max(0, rawX), Math.max(0, metrics.clientWidth - widthPx));
    return applyWindowBounds({ x, y: 0, width: widthPx, height: metrics.clientHeight }, dpi, force);
  }

  function applyPosition(force = false): boolean {
    if (!hwnd || !trayHwnd) return false;

    if (currentGap?.legacy) {
      const dpi = getTaskbarMetrics(trayHwnd)?.dpiScale || 1;
      return applyWindowBounds(currentGap.bounds, dpi, force);
    }

    if (!currentGap) {
      if (fallbackMetrics) return applyFallbackPosition(fallbackMetrics, force);
      return false;
    }

    const { side, gap, dpi, height } = currentGap;
    const windowWidthCss = clampWindowWidth({
      contentWidthCss: effectiveDesiredWidthCss(),
      gapWidthCss: gap.right - gap.left,
    });
    if (windowWidthCss === 0) return false;

    const xPx = Math.round(
      (gap.left +
        (side === 'left'
          ? DOCK_MARGIN_CSS
          : gap.right - gap.left - DOCK_MARGIN_CSS - windowWidthCss)) *
        dpi
    );
    return applyWindowBounds(
      {
        x: xPx,
        y: 0,
        width: Math.round(windowWidthCss * dpi),
        height,
      },
      dpi,
      force
    );
  }

  function updateVisibility(forceRaiseLegacy = false): void {
    if (!isWindowAlive(win)) {
      visible = false;
      return;
    }

    const nativeVisible = hwnd ? isWindowVisible(hwnd) : false;

    if (!computeWantVisible()) {
      if (win.isVisible() || nativeVisible) {
        try {
          win.hide();
        } catch {
          // 下面再用原生 ShowWindow(SW_HIDE) 兜底
        }
        if (nativeVisible) hideWindow(hwnd);
        log('taskbar widget hidden', { hwnd: String(hwnd) });
      }
      visible = false;
      return;
    }

    const wasShown = win.isVisible() || nativeVisible;
    if (!wasShown) {
      applyPosition(true);
      if (isLegacyWindows()) ensureLegacyTopmost(true);
      win.showInactive();
    }
    visible = true;
    applyPosition(!wasShown);
    if (isLegacyWindows()) {
      ensureLegacyTopmost(forceRaiseLegacy || !wasShown);
    } else {
      assertTopChild(hwnd);
    }
    if (!wasShown) {
      log('taskbar widget shown', {
        hwnd: String(hwnd),
        nativeVisible: hwnd ? isWindowVisible(hwnd) : false,
        rect: getWindowRect(hwnd),
        styles: getWindowStyleInfo(hwnd),
      });
    }
  }

  function applyLegacyGap(): boolean | null {
    if (!enabled || !hwnd || !trayHwnd) return null;

    if (!hasContent) {
      legacyLayout.restore();
      currentGap = null;
      fallbackMetrics = null;
      updateVisibility();
      return false;
    }

    if (fullscreen) {
      updateVisibility();
      return false;
    }

    const result = legacyLayout.apply({ trayHwnd, widthCss });
    if (result.ok) {
      setAlign('end');
      if (result.vertical !== verticalTaskbar) {
        verticalTaskbar = result.vertical;
        notifyStateChange();
      }
      currentGap = { side: 'right', legacy: true, bounds: result.bounds };
      fallbackMetrics = null;
      setLightTaskbar(defaultLightTaskbar());
      updateVisibility(result.taskListMoved);
      return true;
    }

    if (result.reason === 'retry') {
      return true;
    }

    if (result.reason === 'no-space' || result.reason === 'waiting') {
      currentGap = null;
      fallbackMetrics = null;
      updateVisibility();
      return false;
    }

    legacyLayout.restore();
    return null;
  }

  async function resolveGap(): Promise<boolean> {
    const expectedHwnd = hwnd;
    const expectedTray = trayHwnd;

    if (isLegacyWindows() && legacyLayout.isUsable()) {
      const legacy = applyLegacyGap();
      if (legacy !== null) {
        if (!enabled || !hwnd || !trayHwnd || hwnd !== expectedHwnd || trayHwnd !== expectedTray) {
          return false;
        }
        return legacy;
      }
    }

    // 全屏覆盖任务栏期间不做 UIA 探测，避免采集到异常或空按钮树污染已有空档。
    if (fullscreen || !trayHwnd) {
      return false;
    }

    const metricsBefore = getTaskbarMetrics(trayHwnd);
    const probe = await probeTaskbar({ taskbarHwnd: trayHwnd });

    if (
      !enabled ||
      fullscreen ||
      !hwnd ||
      !trayHwnd ||
      hwnd !== expectedHwnd ||
      trayHwnd !== expectedTray
    ) {
      return false;
    }

    const metrics = getTaskbarMetrics(trayHwnd);
    if (!metrics) {
      resetProbeTransientState();
      currentGap = null;
      fallbackMetrics = null;
      updateVisibility();
      return false;
    }

    if (metrics.vertical) {
      resetProbeTransientState();
      currentGap = null;
      fallbackMetrics = null;
      updateVisibility();
      return false;
    }

    if (verticalTaskbar) {
      verticalTaskbar = false;
      notifyStateChange();
    }

    // 异步探测期间任务栏坐标、尺寸或 DPI 发生变化时，按钮屏幕坐标已过期，丢弃并重试。
    if (metricsBefore && !sameMetricsGeometry(metricsBefore, metrics)) {
      if (currentGap && !isGapCompatibleWithMetrics(currentGap, metrics)) {
        currentGap = null;
        updateVisibility();
      }
      metricsDriftRetryCount += 1;
      if (metricsDriftRetryCount <= MAX_METRICS_DRIFT_RETRIES) {
        scheduleRetryProbe(sideFlipConfirmDelayMs);
      }
      return false;
    }
    metricsDriftRetryCount = 0;

    const compatibleGap: ModernGapState | null =
      currentGap && !currentGap.legacy && isGapCompatibleWithMetrics(currentGap, metrics)
        ? currentGap
        : null;
    const hasCompatibleGap = compatibleGap !== null;
    const buttonsCss =
      probe && probe.buttons.length > 0 ? filterButtonsInTaskbarBand(probe.buttons, metrics) : [];

    // 探测失败或返回空/全离屏按钮列表：切屏或退出全屏瞬间 UIA 树常短暂为空。
    // 已有同几何空档时保留原位并做有界重试，绝不立刻跳到右侧兜底；
    // 无可用空档时先重试，连续失败后再退回托盘左侧兜底。
    if (!probe || buttonsCss.length === 0) {
      emptyProbeCount += 1;
      oppositeSideProbeCount = 0;
      noGapProbeCount = 0;

      if (compatibleGap) {
        if (emptyProbeCount <= retryDelaysMs.length) {
          scheduleRetryProbe(retryDelaysMs[emptyProbeCount - 1]);
        }
        logLayoutState('probe-empty-keep-gap', 'taskbar UIA probe empty; keeping the last good gap', {
          attempt: emptyProbeCount,
          side: compatibleGap.side,
          gap: compatibleGap.gap,
        });
        return false;
      }

      if (emptyProbeCount <= retryDelaysMs.length) {
        currentGap = null;
        fallbackMetrics = null;
        updateVisibility();
        scheduleRetryProbe(retryDelaysMs[emptyProbeCount - 1]);
        logLayoutState('probe-empty-retry', 'taskbar UIA probe empty; waiting to retry', {
          attempt: emptyProbeCount,
        });
        return false;
      }

      setAlign('end');
      currentGap = null;
      fallbackMetrics = metrics;
      updateVisibility();
      logLayoutState('fallback-tray', 'taskbar UIA probe repeatedly empty; using tray fallback', {
        attempts: emptyProbeCount,
      });
      return false;
    }

    emptyProbeCount = 0;

    const dpi = metrics.dpiScale || 1;
    const taskbarWidthCss = metrics.clientWidth / dpi;
    const taskbarHeightCss = metrics.clientHeight / dpi;

    const preferredSide = sideFor({ osBuild: probe.osBuild, taskbarAl: probe.taskbarAl });
    const otherSide: 'left' | 'right' = preferredSide === 'left' ? 'right' : 'left';
    const gapInput = {
      taskbarWidth: taskbarWidthCss,
      taskbarHeight: taskbarHeightCss,
      buttons: buttonsCss,
    };

    const preferredGap = selectGap({
      ...gapInput,
      side: preferredSide,
      allowOppositeSide: false,
    });
    if (preferredGap) {
      oppositeSideProbeCount = 0;
      noGapProbeCount = 0;
      setAlign(preferredSide === 'left' ? 'start' : 'end');
      setLightTaskbar(probe.lightTaskbar ?? defaultLightTaskbar());
      fallbackMetrics = null;
      currentGap = {
        side: preferredSide,
        gap: preferredGap,
        dpi,
        height: metrics.clientHeight,
        taskbarWidthPx: metrics.clientWidth,
      };
      updateVisibility();
      logLayoutState(`gap:${preferredSide}`, 'taskbar widget docked to preferred side', {
        side: preferredSide,
        gap: preferredGap,
      });
      return true;
    }

    const oppositeGap = selectGap({
      ...gapInput,
      side: otherSide,
      allowOppositeSide: false,
    });
    if (oppositeGap) {
      noGapProbeCount = 0;
      // 尚未稳定停靠在另一侧时需二次探测确认，防止切屏/退出全屏动画中途瞬态切到右侧。
      const alreadyOnOtherSide = compatibleGap !== null && compatibleGap.side === otherSide;
      if (!alreadyOnOtherSide) {
        oppositeSideProbeCount += 1;
        if (oppositeSideProbeCount < 2) {
          if (!hasCompatibleGap) {
            currentGap = null;
            fallbackMetrics = null;
            updateVisibility();
          }
          scheduleRetryProbe(sideFlipConfirmDelayMs);
          logLayoutState(
            `confirm-opposite:${otherSide}`,
            'preferred taskbar side unavailable; confirming before switching sides',
            { preferredSide, otherSide, keptGap: hasCompatibleGap }
          );
          return false;
        }
      }

      oppositeSideProbeCount = 0;
      setAlign(otherSide === 'left' ? 'start' : 'end');
      setLightTaskbar(probe.lightTaskbar ?? defaultLightTaskbar());
      fallbackMetrics = null;
      currentGap = {
        side: otherSide,
        gap: oppositeGap,
        dpi,
        height: metrics.clientHeight,
        taskbarWidthPx: metrics.clientWidth,
      };
      updateVisibility();
      logLayoutState(`gap:${otherSide}`, 'taskbar widget docked to opposite side', {
        side: otherSide,
        gap: oppositeGap,
      });
      return true;
    }

    // 两侧均无可用空档：若原本有同几何空档，先二次确认一次再隐藏，防止动画瞬间误隐。
    oppositeSideProbeCount = 0;
    if (hasCompatibleGap) {
      noGapProbeCount += 1;
      if (noGapProbeCount < 2) {
        scheduleRetryProbe(sideFlipConfirmDelayMs);
        return false;
      }
    }

    noGapProbeCount = 0;
    setAlign(preferredSide === 'left' ? 'start' : 'end');
    setLightTaskbar(probe.lightTaskbar ?? defaultLightTaskbar());
    currentGap = null;
    fallbackMetrics = null;
    updateVisibility();
    logLayoutState('no-gap', 'no usable taskbar gap found; hiding widget', { preferredSide });
    return false;
  }

  function probeAndApply(): Promise<boolean> {
    if (!enabled || !hwnd || !trayHwnd) return Promise.resolve(false);
    const legacyActive = isLegacyWindows() && legacyLayout.isUsable();
    if (fullscreen && !legacyActive) return Promise.resolve(false);

    if (probeRetryTimer !== null) clearTimeout(probeRetryTimer);
    probeRetryTimer = null;
    if (probeDebounceTimer !== null) clearTimeout(probeDebounceTimer);
    probeDebounceTimer = null;

    const requestedKey = `${hwnd}:${trayHwnd}`;

    if (probeInFlight && shouldCoalesceProbe(probeInFlightKey, requestedKey)) {
      probeRerunRequested = true;
      return probeInFlight;
    }

    probeRerunRequested = false;
    lastProbeAt = Date.now();

    let promise: Promise<boolean> | null = null;
    promise = (async () => {
      try {
        return await resolveGap();
      } catch (error) {
        log('taskbar probe failed; keeping the last good gap', {
          message: error instanceof Error ? error.message : String(error),
        });
        return false;
      } finally {
        if (probeInFlight === promise) {
          probeInFlight = null;
          probeInFlightKey = null;
          if (probeRerunRequested) {
            probeRerunRequested = false;
            probeAndApply();
          }
        }
      }
    })();

    probeInFlight = promise;
    probeInFlightKey = requestedKey;
    return promise;
  }

  function scheduleProbe(): void {
    if (!enabled || fullscreen) return;
    if (probeDebounceTimer !== null) clearTimeout(probeDebounceTimer);
    const sinceLastProbe = Date.now() - lastProbeAt;
    const delay = Math.max(probeDebounceMs, minProbeIntervalMs - sinceLastProbe);
    probeDebounceTimer = setTimeout(() => {
      probeDebounceTimer = null;
      if (!enabled || fullscreen) return;
      probeAndApply();
    }, delay);
  }

  function pollTaskbarState(): void {
    if (!enabled) return;
    try {
      if ((trayHwnd && !isWindow(trayHwnd)) || (hwnd && !isWindow(hwnd))) {
        recreateWindow();
        return;
      }

      if (targetTaskbarChanged()) return;

      const taskbarMetrics = getTaskbarMetrics(trayHwnd);
      if (taskbarMetrics) {
        const key = metricsKey(taskbarMetrics);
        if (!lastTaskbarMetrics) lastTaskbarMetrics = key;
        else if (key !== lastTaskbarMetrics) scheduleMetricsRecreate();
      }

      if (visible && !fullscreen && hwnd && isWindow(hwnd)) {
        if (isLegacyWindows()) ensureLegacyTopmost(false);
        else assertTopChild(hwnd);
      }
      if (isLegacyWindows() && legacyLayout.isUsable()) probeAndApply();

      const fingerprint = getTaskbarWindowsFingerprint();
      if (fingerprint !== null) {
        if (lastFingerprint !== null && fingerprint !== lastFingerprint) scheduleProbe();
        lastFingerprint = fingerprint;
      }

      const light = readSystemUsesLightTheme();
      if (light !== null) {
        if (lastLightTheme !== null && light !== lastLightTheme) setLightTaskbar(light);
        lastLightTheme = light;
      }

      const alignment = readTaskbarAlignment();
      if (alignment !== null) {
        if (lastAlignment !== null && alignment !== lastAlignment) probeAndApply();
        lastAlignment = alignment;
      }
    } catch (error) {
      log('failed to poll taskbar state', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function onDisplayMetrics(): void {
    lastWindowKey = null;
    lastContentSizeKey = null;
    if (targetTaskbarChanged()) return;
    scheduleMetricsRecreate();
    refreshFullscreen();
    if (fullscreen) return;
    if (isLegacyWindows() && legacyLayout.isUsable()) {
      probeAndApply();
      return;
    }
    if (currentGap && trayHwnd) {
      const liveMetrics = getTaskbarMetrics(trayHwnd);
      if (!isGapCompatibleWithMetrics(currentGap, liveMetrics)) {
        currentGap = null;
        updateVisibility();
      }
    }
    // 切屏/分辨率切换事件可能连续触发，短暂防抖待 Explorer 重排完成后再探测。
    scheduleRetryProbe(displayMetricsProbeDelayMs);
  }

  function startMonitors(): void {
    stopMonitors();
    const { screen } = getElectronApi();
    lastFingerprint = getTaskbarWindowsFingerprint();
    lastLightTheme = readSystemUsesLightTheme();
    lastAlignment = readTaskbarAlignment();

    pollTimer = setInterval(pollTaskbarState, pollIntervalMs);
    fullscreenTimer = setInterval(refreshFullscreen, fullscreenIntervalMs);
    heartbeatTimer = setInterval(() => {
      if (enabled && hasContent && !fullscreen) probeAndApply();
    }, probeHeartbeatMs);

    screen.on('display-metrics-changed', onDisplayMetrics);
    screen.on('display-added', onDisplayMetrics);
    screen.on('display-removed', onDisplayMetrics);
  }

  function stopMonitors(): void {
    if (pollTimer !== null) clearInterval(pollTimer);
    pollTimer = null;
    if (fullscreenTimer !== null) clearInterval(fullscreenTimer);
    fullscreenTimer = null;
    if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    if (probeDebounceTimer !== null) clearTimeout(probeDebounceTimer);
    probeDebounceTimer = null;
    resetProbeTransientState();
    if (metricsRecreateTimer !== null) clearTimeout(metricsRecreateTimer);
    metricsRecreateTimer = null;
    lastTaskbarMetrics = null;
    lastLayoutLogKey = null;
    fullscreen = false;

    const api = resolveElectron(injectedElectron);
    if (api?.screen) {
      api.screen.removeListener('display-metrics-changed', onDisplayMetrics);
      api.screen.removeListener('display-added', onDisplayMetrics);
      api.screen.removeListener('display-removed', onDisplayMetrics);
    }
  }

  function scheduleRecreate(): void {
    if (!enabled) return;
    if (recreateTimer !== null) clearTimeout(recreateTimer);
    recreateTimer = setTimeout(() => {
      recreateTimer = null;
      if (enabled) recreateWindow();
    }, recreateDelayMs);
  }

  function destroyWindow(): void {
    const current = win;
    win = null;
    hwnd = null;
    trayHwnd = null;
    visible = false;
    currentGap = null;
    fallbackMetrics = null;
    lastWindowKey = null;
    lastContentSizeKey = null;
    lastLayoutLogKey = null;
    probeRerunRequested = false;
    resetProbeTransientState();
    if (current && !current.isDestroyed()) current.destroy();
  }

  function recreateWindow(): void {
    if (!enabled) return;
    if (recreateTimer !== null) clearTimeout(recreateTimer);
    recreateTimer = null;
    try {
      // Explorer 重启后旧任务列表句柄已失效需重置；仅渲染进程崩溃时保留压缩状态减少图标抖动。
      if (!trayHwnd || !isWindow(trayHwnd)) legacyLayout.reset();
      destroyWindow();
      createWindow({ pending: false, notifyUser: false });
    } catch (error) {
      log('failed to recreate the taskbar widget window', {
        message: error instanceof Error ? error.message : String(error),
      });
      destroyWindow();
      scheduleRecreate();
    }
  }

  function failEnablement(error: unknown, notifyUser: boolean): void {
    log('failed to enable taskbar widget', {
      message: error instanceof Error ? error.message : String(error),
      nativeError: getNativeInitError(),
    });
    enabled = false;
    stopMonitors();
    if (recreateTimer !== null) clearTimeout(recreateTimer);
    recreateTimer = null;
    destroyWindow();
    legacyLayout.reset();
    if (typeof onEnableFailed === 'function') {
      onEnableFailed(error instanceof Error ? error : new Error(String(error)), { notifyUser });
    }
  }

  function handleEmbedFailure(
    context: { pending: boolean; notifyUser: boolean },
    message: string
  ): void {
    if (context.pending) {
      failEnablement(new Error(message), context.notifyUser);
      return;
    }
    log(`${message}; retrying`);
    scheduleRecreate();
  }

  function createWindow(context: { pending?: boolean; notifyUser?: boolean } = {}): void {
    if (isWindowAlive(win)) return;
    const { BrowserWindow, screen } = getElectronApi();

    const windowContext = {
      pending: context.pending === true,
      notifyUser: context.notifyUser === true,
    };

    if (recreateTimer !== null) clearTimeout(recreateTimer);
    recreateTimer = null;
    if (metricsRecreateTimer !== null) clearTimeout(metricsRecreateTimer);
    metricsRecreateTimer = null;

    const owner =
      typeof getOwnerWindow === 'function' ? (getOwnerWindow() as OwnerWindowLike | null) : null;
    const primaryTaskbar = findTaskbar();
    const targetTaskbar = resolveTargetTaskbar();
    const onPrimaryTaskbar = !targetTaskbar || !primaryTaskbar || targetTaskbar === primaryTaskbar;
    const targetDisplay =
      onPrimaryTaskbar || !owner || owner.isDestroyed()
        ? screen.getPrimaryDisplay()
        : screen.getDisplayMatching(owner.getBounds());

    const targetMetrics = targetTaskbar ? getTaskbarMetrics(targetTaskbar) : null;
    const verticalTarget = targetMetrics
      ? targetMetrics.vertical === true || targetMetrics.clientHeight > targetMetrics.clientWidth
      : verticalTaskbar;
    verticalTaskbar = verticalTarget;

    // 初始窗口覆盖目标方向最大可能尺寸，避免透明窗口在 SetParent 后合成 surface 只缩不涨。
    const initialWidth =
      verticalTarget && targetMetrics
        ? Math.max(1, Math.round(targetMetrics.clientWidth / (targetMetrics.dpiScale || 1)))
        : Math.max(1, Math.round(targetDisplay.bounds.width));
    const initialHeight = verticalTarget ? Math.max(1, Math.round(targetDisplay.bounds.height)) : 200;

    const next = new BrowserWindow({
      x: targetDisplay.bounds.x,
      y: targetDisplay.bounds.y,
      width: initialWidth,
      height: initialHeight,
      frame: false,
      thickFrame: false,
      transparent: true,
      backgroundColor: '#00000000',
      skipTaskbar: true,
      resizable: false,
      movable: false,
      focusable: false,
      hasShadow: false,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        ...(preload ? { preload } : {}),
        ...webPreferences,
      },
    });

    if (typeof hardenWindow === 'function') {
      hardenWindow(next.webContents, htmlPath);
    }

    win = next;
    if (ignoreMouseEvents) {
      try {
        next.setIgnoreMouseEvents(true);
      } catch {
        // 不支持时忽略
      }
    }
    hwnd = null;
    trayHwnd = null;
    visible = false;
    currentGap = null;
    fallbackMetrics = null;
    lastWindowKey = null;
    lastContentSizeKey = null;
    lastLayoutLogKey = null;
    resetProbeTransientState();

    if (typeof load === 'function') {
      load(next);
    } else if (htmlPath) {
      next.loadFile(htmlPath);
    } else {
      throw new Error('createTaskbarWidget requires either `htmlPath` or `load`');
    }

    next.webContents.on('did-finish-load', () => {
      if (win !== next || next.isDestroyed()) return;

      const nextHwnd = getNativeHwnd(next);
      const nextTrayHwnd = resolveTargetTaskbar();
      if (!nextHwnd || !nextTrayHwnd) {
        handleEmbedFailure(windowContext, 'taskbar window not found');
        return;
      }

      if (!embedWindow(nextHwnd, nextTrayHwnd)) {
        log('embed verification failed', {
          hwnd: String(nextHwnd),
          trayHwnd: String(nextTrayHwnd),
          parent: String(getWindowParent(nextHwnd)),
          ancestor: String(getWindowAncestor(nextHwnd)),
        });
        handleEmbedFailure(windowContext, 'failed to embed the widget into the taskbar container');
        return;
      }

      windowContext.pending = false;
      hwnd = nextHwnd;
      trayHwnd = nextTrayHwnd;
      const nextMetrics = getTaskbarMetrics(nextTrayHwnd);
      verticalTaskbar = nextMetrics
        ? nextMetrics.vertical === true || nextMetrics.clientHeight > nextMetrics.clientWidth
        : verticalTaskbar;
      lastTaskbarMetrics = metricsKey(nextMetrics);
      const windowsParent = getWindowParent(nextHwnd);
      log('taskbar widget embedded', {
        hwnd: String(nextHwnd),
        trayHwnd: String(nextTrayHwnd),
        windowsParent: windowsParent ? String(windowsParent) : null,
        osBuild: getOsBuild(),
        legacy: isLegacyWindows(),
        metrics: lastTaskbarMetrics,
        styles: getWindowStyleInfo(nextHwnd),
      });

      if (typeof onEmbedded === 'function') {
        onEmbedded({ win: next, state: getState() });
      }
      try {
        fullscreen = isFullscreenForeground({
          trayHwnd: nextTrayHwnd,
          ownHwnd: nextHwnd,
          bounds: targetMonitorBounds(),
        });
      } catch {
        fullscreen = false;
      }
      updateVisibility();
      probeAndApply();
    });

    next.on('closed', () => {
      if (win !== next) return;
      win = null;
      hwnd = null;
      trayHwnd = null;
      visible = false;
      currentGap = null;
      fallbackMetrics = null;
      lastWindowKey = null;
      lastContentSizeKey = null;
      lastLayoutLogKey = null;
      resetProbeTransientState();
      if (!enabled) return;
      if (windowContext.pending) {
        failEnablement(new Error('taskbar window closed before embedding'), windowContext.notifyUser);
      } else {
        recreateWindow();
      }
    });

    next.webContents.on(
      'did-fail-load',
      (
        _event: unknown,
        errorCode: unknown,
        errorDescription: unknown,
        _validatedURL: unknown,
        isMainFrame: unknown
      ) => {
        if (win !== next) return;
        if (isMainFrame === false) return;
        // ERR_ABORTED (-3) 可在主动重载或销毁窗口时触发，避免误报失败
        if (errorCode === -3) return;
        const detail = errorDescription
          ? errorCode !== undefined
            ? `${errorDescription} (${errorCode})`
            : String(errorDescription)
          : errorCode !== undefined
            ? `code ${errorCode}`
            : 'unknown error';
        const message = `taskbar widget failed to load: ${detail}`;
        if (windowContext.pending) {
          failEnablement(new Error(message), windowContext.notifyUser);
          return;
        }
        log(`${message}; retrying`);
        destroyWindow();
        scheduleRecreate();
      }
    );

    next.webContents.on('render-process-gone', () => {
      if (win !== next) return;
      if (windowContext.pending) {
        failEnablement(
          new Error('renderer exited before the widget was embedded'),
          windowContext.notifyUser
        );
        return;
      }
      destroyWindow();
      scheduleRecreate();
    });
  }

  /** 启动任务栏嵌入并开始监听系统状态。非 Windows 或任务栏不可用时返回 `false`。 */
  function enable({ notifyUser = false }: { notifyUser?: boolean } = {}): boolean {
    if (platform !== 'win32') return false;
    if (enabled && isWindowAlive(win)) return true;

    try {
      const tray = resolveTargetTaskbar();
      if (!tray) {
        throw new Error(
          'Shell_TrayWnd not found; native helpers are unavailable or the taskbar is missing'
        );
      }
      const metrics = getTaskbarMetrics(tray);
      if (!metrics) {
        throw new Error('taskbar metrics unavailable; native helpers failed');
      }

      const vertical = metrics.vertical === true || metrics.clientHeight > metrics.clientWidth;
      if (vertical && !isLegacyWindows()) {
        throw new Error('vertical taskbars are only supported on Windows 10');
      }
      verticalTaskbar = vertical;

      log('enabling taskbar widget', {
        osBuild: getOsBuild(),
        legacy: isLegacyWindows(),
        vertical,
        trayHwnd: String(tray),
        clientWidth: metrics.clientWidth,
        clientHeight: metrics.clientHeight,
        dpiScale: metrics.dpiScale,
        monitorRect: getMonitorRect(tray),
        nativeError: getNativeInitError(),
      });

      enabled = true;
      startMonitors();
      createWindow({ pending: true, notifyUser });
      return true;
    } catch (error) {
      failEnablement(error, notifyUser);
      return false;
    }
  }

  /** 停用组件、销毁窗口并恢复 Windows 10 任务列表宽度。 */
  function disable(): void {
    enabled = false;
    stopMonitors();
    if (recreateTimer !== null) clearTimeout(recreateTimer);
    recreateTimer = null;
    destroyWindow();
    legacyLayout.reset();
    log('taskbar widget disabled');
  }

  /** 退出清理（静默释放定时器、窗口与 Win10 任务列表压缩状态）。 */
  function dispose(): void {
    enabled = false;
    stopMonitors();
    if (recreateTimer !== null) clearTimeout(recreateTimer);
    recreateTimer = null;
    destroyWindow();
    legacyLayout.reset();
  }

  /** 更新是否有内容可显示：置为 `false` 时隐藏并在 Windows 10 上恢复任务列表。 */
  function setHasContent(value: boolean): void {
    const next = Boolean(value);
    const changed = hasContent !== next;
    hasContent = next;
    updateVisibility();
    if (changed && enabled) probeAndApply();
  }

  /** 由渲染进程回报内容测量宽度（CSS px）。 */
  function setContentWidth(px: number): void {
    const width = Number(px);
    if (!Number.isFinite(width) || width <= 0) return;
    const nextWidth = Math.max(1, Math.round(width));
    if (nextWidth === widthCss) return;
    widthCss = nextWidth;
    if (isLegacyWindows() && legacyLayout.isUsable()) {
      // 固定宽度已生效时歌词换长短行不改变窗口宽度，跳过多余的 Win10 布局重算；
      // 但在空间受限已退回 'content' 预留模式时仍需随内容宽度重算布局。
      if (
        fixedStripCss > 0 &&
        currentGap?.legacy &&
        legacyLayout.getReserveMode?.() !== 'content'
      ) {
        return;
      }
      probeAndApply();
    } else {
      updateVisibility();
    }
  }

  /** 主动同步可见性并触发一次空档重测（例如渲染进程完成挂载上报 ready 时）。 */
  function refresh(): Promise<boolean> {
    updateVisibility();
    return probeAndApply();
  }

  return {
    enable,
    disable,
    dispose,
    isEnabled: () => enabled,
    isRunning: () => platform === 'win32' && enabled && isWindowAlive(win),
    isVisible: () => visible,
    getWindow: () => win,
    getState,
    setHasContent,
    setContentWidth,
    send,
    refresh,
  };
}
