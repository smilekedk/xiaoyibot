$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$raw = [Convert]::FromBase64String([Console]::In.ReadToEnd())
$data = [System.Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class XiaoyiNative {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
}
'@
function Get-Target {
  $processInfo = Get-Process -Id ([int]$data.processId)
  if ($processInfo.MainWindowHandle -eq 0) { throw 'The process has no accessible main window.' }
  return [System.Windows.Automation.AutomationElement]::FromHandle($processInfo.MainWindowHandle)
}
function Get-Observation {
  $processInfo = Get-Process -Id ([int]$data.processId)
  $root = Get-Target
  $elements = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  if ($elements.Count -gt 4000) { throw 'Window contains too many controls to verify. Narrow the application view and inspect again.' }
  $rows = @()
  for ($i = 0; $i -lt $elements.Count; $i++) {
    try {
      $current = $elements.Item($i).Current
      if ($current.IsOffscreen) { continue }
      $rect = $current.BoundingRectangle
      $valuePattern = $null
      $observedValue = $null
      if (-not $current.IsPassword -and $elements.Item($i).TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$valuePattern)) { $observedValue = ([System.Windows.Automation.ValuePattern]$valuePattern).Current.Value }
      $rows += [pscustomobject]@{ name = $current.Name; automationId = $current.AutomationId; type = $current.ControlType.ProgrammaticName; value = $observedValue; enabled = $current.IsEnabled; password = $current.IsPassword; x = [int]$rect.X; y = [int]$rect.Y; width = [int]$rect.Width; height = [int]$rect.Height }
    } catch { }
  }
  $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
  $focusId = if ($focused -and $focused.Current.ProcessId -eq [int]$data.processId) { $focused.GetRuntimeId() -join ':' } else { '' }
  $identity = [ordered]@{ processId = [int]$data.processId; startedAt = $processInfo.StartTime.ToUniversalTime().Ticks.ToString(); windowHandle = $processInfo.MainWindowHandle.ToString(); title = $root.Current.Name; focused = $focusId }
  # Approval may bring the client to the foreground. Validate the stored focus
  # separately after activation, while binding this hash to the window and controls.
  $hashIdentity = [ordered]@{ processId = $identity.processId; startedAt = $identity.startedAt; windowHandle = $identity.windowHandle; title = $identity.title }
  $encoded = [System.Text.Encoding]::UTF8.GetBytes(([ordered]@{ identity = $hashIdentity; elements = $rows } | ConvertTo-Json -Depth 8 -Compress))
  if ($encoded.Length -gt 2000000) { throw 'Window observation is too large to verify. Narrow the view and inspect again.' }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { $stateHash = [Convert]::ToBase64String($sha.ComputeHash($encoded)) } finally { $sha.Dispose() }
  $identity['stateHash'] = $stateHash
  return @{ identity = $identity; elements = $rows; title = $root.Current.Name; processId = [int]$data.processId }
}
function Assert-Observation {
  try {
    if (-not $data.expectedSnapshot) { throw 'No observation.' }
    $live = Get-Observation
    if ($live.identity.stateHash -ne $data.expectedSnapshot.stateHash) { throw 'Window, process or controls changed.' }
  } catch { throw 'XIAOYI_STALE_DESKTOP: inspect the current window again before sending input.' }
}
function Assert-Focus {
  $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
  if (-not $data.expectedSnapshot.focused -or -not $focused -or $focused.Current.ProcessId -ne [int]$data.processId -or ($focused.GetRuntimeId() -join ':') -ne $data.expectedSnapshot.focused) {
    throw 'XIAOYI_STALE_DESKTOP: focus changed; inspect the focused control before sending input.'
  }
}
function Activate-Target {
  $scriptShell = New-Object -ComObject WScript.Shell
  if (-not $scriptShell.AppActivate([int]$data.processId)) { throw 'Unable to activate the requested window.' }
  Start-Sleep -Milliseconds 250
  [uint32]$foregroundPid = 0
  [void][XiaoyiNative]::GetWindowThreadProcessId([XiaoyiNative]::GetForegroundWindow(), [ref]$foregroundPid)
  if ($foregroundPid -ne [uint32]$data.processId) { throw 'Foreground window changed. No input was sent.' }
}
switch ($data.operation) {
  'inspect' {
    $observation = Get-Observation
    $offset = if ($data.offset) { [int]$data.offset } else { 0 }
    $total = $observation.elements.Count
    $pageRows = @()
    $pageLength = 0
    foreach ($row in @($observation.elements | Select-Object -Skip $offset -First 250)) {
      $display = $row.PSObject.Copy()
      if ($display.name.Length -gt 500) { $display.name = $display.name.Substring(0, 500) + '...'; $display | Add-Member -NotePropertyName nameTruncated -NotePropertyValue $true }
      if ($display.value -and $display.value.Length -gt 500) { $display.value = $display.value.Substring(0, 500) + '...'; $display | Add-Member -NotePropertyName valueTruncated -NotePropertyValue $true }
      $length = ($display | ConvertTo-Json -Compress).Length
      if ($pageRows.Count -gt 0 -and $pageLength + $length -gt 18000) { break }
      $pageRows += $display
      $pageLength += $length
    }
    $observation.elements = $pageRows
    $observation.totalElements = $total
    $observation.nextOffset = if ($offset + $pageRows.Count -lt $total) { $offset + $pageRows.Count } else { $null }
    $observation | ConvertTo-Json -Depth 8 -Compress
  }
  'input' {
    Assert-Observation
    Activate-Target
    if ($data.text -or $data.keys) { Assert-Focus }
    if ($data.text) {
      $escaped = [regex]::Replace([string]$data.text, '[+^%~(){}\[\]]', { param($match) '{' + $match.Value + '}' })
      [System.Windows.Forms.SendKeys]::SendWait($escaped)
    }
    if ($data.keys) {
      # Text can itself move focus or open a dialog. Do not send the next key there.
      try { Assert-Focus } catch {
        if ($data.text) { throw 'Text was sent but focus changed before keys; inspect the result before continuing.' }
        throw
      }
      [System.Windows.Forms.SendKeys]::SendWait([string]$data.keys)
    }
    '{"sent":true,"verify":"Inspect the target window to verify the result."}'
  }
  'click' {
    Assert-Observation
    $root = Get-Target
    $property = if ($data.automationId) { [System.Windows.Automation.AutomationElement]::AutomationIdProperty } else { [System.Windows.Automation.AutomationElement]::NameProperty }
    $value = if ($data.automationId) { [string]$data.automationId } else { [string]$data.name }
    if (-not $value) { throw 'An automationId or exact control name is required.' }
    $condition = New-Object System.Windows.Automation.PropertyCondition($property, $value)
    $matches = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
    if ($matches.Count -ne 1) { throw 'The selector must match exactly one control.' }
    $element = $matches.Item(0)
    if (-not $element.Current.IsEnabled -or $element.Current.IsOffscreen) { throw 'The target control is disabled or offscreen.' }
    $pattern = $null
    if ($element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { ([System.Windows.Automation.InvokePattern]$pattern).Invoke() }
    else {
      Activate-Target
      $point = $element.GetClickablePoint()
      [void][XiaoyiNative]::SetCursorPos([int]$point.X, [int]$point.Y)
      [XiaoyiNative]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
      [XiaoyiNative]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
    }
    '{"clicked":true,"verify":"Inspect the target window to verify the result."}'
  }
  'screenshot' {
    $root = Get-Target
    $rect = $root.Current.BoundingRectangle
    if ($rect.Width -lt 1 -or $rect.Height -lt 1 -or $rect.Width -gt 8000 -or $rect.Height -gt 8000) { throw 'The window rectangle is not available.' }
    $bitmap = New-Object System.Drawing.Bitmap([int]$rect.Width, [int]$rect.Height)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
      $graphics.CopyFromScreen([int]$rect.X, [int]$rect.Y, 0, 0, $bitmap.Size)
      $bitmap.Save([string]$data.output, [System.Drawing.Imaging.ImageFormat]::Png)
      '{"saved":true}'
    } finally { $graphics.Dispose(); $bitmap.Dispose() }
  }
  default { throw 'Unsupported desktop operation.' }
}
