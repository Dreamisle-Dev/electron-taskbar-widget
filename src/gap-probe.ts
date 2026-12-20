/**
 * Windows UI Automation（UIA）任务栏按钮探测模块。
 *
 * 零 Electron / `koffi` 依赖：通过短生命周期 `powershell.exe` 进程读取目标任务栏内
 * 所有按钮的屏幕矩形、任务栏对齐设置（`TaskbarAl`）、系统浅色主题设置与 OS 构建号，
 * 并以 JSON 形式返回。所有脚本拼装与输出解析函数均导出，可在任意平台直接单测。
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export interface ProbeButton {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ProbeResult {
  buttons: ProbeButton[];
  taskbarAl: number | null;
  lightTaskbar: boolean | null;
  osBuild: number;
}

const PROBE_SCRIPT = String.raw`
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes

$root = [System.Windows.Automation.AutomationElement]::RootElement
$hwndValue = __TASKBAR_HWND__
$taskbar = $null
if ($hwndValue -gt 0) {
  # 指定了任务栏 HWND（含副屏 Shell_SecondaryTrayWnd）时直接按句柄查找，
  # 不可回退到按类名找主任务栏，避免跨屏读错按钮坐标。
  try {
    $taskbar = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwndValue)
  } catch {
    $taskbar = $null
  }
} else {
  $classCondition = New-Object -TypeName System.Windows.Automation.PropertyCondition -ArgumentList ([System.Windows.Automation.AutomationElement]::ClassNameProperty), 'Shell_TrayWnd'
  $taskbar = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $classCondition)
}
$taskbarFound = $null -ne $taskbar

$buttons = @()
$probeOk = $true
if ($taskbarFound) {
  try {
    $buttonCondition = New-Object -TypeName System.Windows.Automation.PropertyCondition -ArgumentList ([System.Windows.Automation.AutomationElement]::ControlTypeProperty), ([System.Windows.Automation.ControlType]::Button)
    $found = $taskbar.FindAll([System.Windows.Automation.TreeScope]::Descendants, $buttonCondition)
    foreach ($element in $found) {
      try {
        $rect = $element.Current.BoundingRectangle
        if ([double]::IsNaN($rect.X) -or [double]::IsInfinity($rect.X) -or
            [double]::IsNaN($rect.Y) -or [double]::IsInfinity($rect.Y) -or
            [double]::IsNaN($rect.Width) -or [double]::IsInfinity($rect.Width) -or
            [double]::IsNaN($rect.Height) -or [double]::IsInfinity($rect.Height)) {
          continue
        }
        if ($rect.Width -gt 1 -and $rect.Height -gt 1) {
          $buttons += @{
            x = [int]$rect.X
            y = [int]$rect.Y
            w = [int]$rect.Width
            h = [int]$rect.Height
          }
        }
      } catch {
        continue
      }
    }
  } catch {
    $probeOk = $false
  }
}

$advanced = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced' -ErrorAction SilentlyContinue
$al = $null
if ($null -ne $advanced -and $null -ne $advanced.TaskbarAl) {
  $al = [int]$advanced.TaskbarAl
}

$personalize = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize' -ErrorAction SilentlyContinue
$light = $null
if ($null -ne $personalize -and $null -ne $personalize.SystemUsesLightTheme) {
  $light = [int]$personalize.SystemUsesLightTheme
}

$build = [Environment]::OSVersion.Version.Build

@{ buttons = @($buttons); taskbarFound = ($taskbarFound -and $probeOk); taskbarAl = $al; lightTaskbar = $light; osBuild = [int]$build } | ConvertTo-Json -Compress -Depth 4
`;

const MAX_INT64_HWND = 0x7fffffffffffffffn;

function formatSafeHwnd(taskbarHwnd: unknown): string {
  if (typeof taskbarHwnd === 'bigint') {
    return taskbarHwnd > 0n && taskbarHwnd <= MAX_INT64_HWND ? taskbarHwnd.toString(10) : '0';
  }
  if (typeof taskbarHwnd === 'number') {
    return Number.isSafeInteger(taskbarHwnd) && taskbarHwnd > 0 ? String(taskbarHwnd) : '0';
  }
  return '0';
}

/**
 * 生成 PowerShell 探测脚本。唯一插值参数为校验过的安全正整数十进制 HWND（`0` 表示查找主任务栏），
 * 支持超过 `Number.MAX_SAFE_INTEGER` 的 64 位 `BigInt` 句柄并杜绝脚本注入风险。
 */
export function buildProbeScript(taskbarHwnd: number | bigint = 0): string {
  const safeHwnd = formatSafeHwnd(taskbarHwnd);
  return PROBE_SCRIPT.replaceAll('__TASKBAR_HWND__', safeHwnd);
}

/** 将脚本文本编码为 `powershell.exe -EncodedCommand` 所需的 UTF-16LE Base64 字符串。 */
export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * 解析探测脚本的标准输出 JSON。
 * 当输出非法、`taskbarFound === false` 或按钮结构不完整时返回 `null`，
 * 避免把「找不到任务栏」误判成「整条任务栏都是空档」。
 */
export function parseProbeOutput(stdout: string): ProbeResult | null {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  if (record.taskbarFound === false) return null;
  if (!Array.isArray(record.buttons)) return null;
  if (!isFiniteNumber(record.osBuild)) return null;

  const buttons: ProbeButton[] = [];
  for (const button of record.buttons) {
    if (!button || typeof button !== 'object') return null;
    const btn = button as Record<string, unknown>;
    if (
      !isFiniteNumber(btn.x) ||
      !isFiniteNumber(btn.y) ||
      !isFiniteNumber(btn.w) ||
      !isFiniteNumber(btn.h)
    ) {
      return null;
    }
    buttons.push({
      x: Math.trunc(btn.x),
      y: Math.trunc(btn.y),
      w: Math.trunc(btn.w),
      h: Math.trunc(btn.h),
    });
  }

  const taskbarAl = isFiniteNumber(record.taskbarAl) ? record.taskbarAl : null;
  const lightTaskbar =
    record.lightTaskbar === null || record.lightTaskbar === undefined
      ? null
      : record.lightTaskbar === 1;

  return { buttons, taskbarAl, lightTaskbar, osBuild: Math.trunc(record.osBuild) };
}

function resolvePowerShellPath(): string | null {
  const systemRoot = process.env.SystemRoot || process.env.windir;
  if (!systemRoot) return null;
  return path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/**
 * 在当前机器上执行一次异步任务栏 UIA 探测。
 * 非 Windows 平台、缺少 `powershell.exe`、超时或解析失败均安全 resolve 为 `null`。
 */
export function probeTaskbar({
  taskbarHwnd = 0,
  timeoutMs = 10000,
}: {
  taskbarHwnd?: number | bigint;
  timeoutMs?: number;
} = {}): Promise<ProbeResult | null> {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve(null);
      return;
    }

    const powershell = resolvePowerShellPath();
    if (!powershell || !existsSync(powershell)) {
      resolve(null);
      return;
    }

    execFile(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        encodePowerShellCommand(buildProbeScript(taskbarHwnd)),
      ],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        resolve(parseProbeOutput(stdout));
      }
    );
  });
}
