$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase, System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PanelClipboard {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
    [DllImport("ole32.dll")] public static extern int OleGetClipboard(out IntPtr content);
    [DllImport("ole32.dll")] public static extern int OleSetClipboard(IntPtr content);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
}
'@

function PropertyCondition($property, $value) {
    New-Object Windows.Automation.PropertyCondition($property, $value)
}

function UniqueElement($parent, $condition, [scriptblock]$matches) {
    $items = $parent.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)
    $visible = @($items | Where-Object { -not $_.Current.IsOffscreen -and (& $matches $_) })
    if ($visible.Count -eq 1) { return $visible[0] }
    if ($visible.Count -gt 1) { throw 'More than one native control matched.' }
}

function ReadValue($element) {
    $value = $element.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
    $text = ([string]$value).Replace("`r`n", "`n").TrimEnd([char]10)
    if ($text -match '^[\s\u200B\uFEFF]*$') { return '' }
    if ($element.Current.ClassName -match '(?:^| )ProseMirror(?: |$)' -and
        $text -ceq $element.Current.Name) { return '' }
    if ($element.Current.Name -ceq 'Message input' -and
        $text -cmatch '^(?:Ask Claude to (?:edit|plan)\u2026?|Reply to Claude|Queue another message\u2026?|.+ to focus or unfocus Claude)$') { return '' }
    return $text
}

function MatchesMessage($element, [string]$text) {
    $actual = ReadValue $element
    if ($actual -ceq $text) { return $true }
    if ($element.Current.ClassName -match '(?:^| )cm-content(?: |$)') {
        # Chromium flattens line elements in CodeMirror's accessibility value.
        return (($actual -replace '\s', '') -ceq ($text -replace '\s', ''))
    }
    return $false
}

function InFrame($element, $frame) {
    $walker = [Windows.Automation.TreeWalker]::RawViewWalker
    while ($null -ne $element) {
        if ([Windows.Automation.Automation]::Compare($element, $frame)) { return $true }
        $element = $walker.GetParent($element)
    }
    return $false
}

function FocusComposer($element, [IntPtr]$handle) {
    $element.SetFocus()
    for ($attempt = 0; $attempt -lt 10; $attempt++) {
        if ([PanelClipboard]::GetForegroundWindow() -ne $handle) { break }
        if (InFrame ([Windows.Automation.AutomationElement]::FocusedElement) $element) { return }
        Start-Sleep -Milliseconds 70
    }
    if ([PanelClipboard]::GetForegroundWindow() -eq $handle) {
        try {
            $point = $element.GetClickablePoint()
            [void][PanelClipboard]::SetCursorPos([int]$point.X, [int]$point.Y)
            Start-Sleep -Milliseconds 100
            [PanelClipboard]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 50
            [PanelClipboard]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 250
            if (InFrame ([Windows.Automation.AutomationElement]::FocusedElement) $element) { return }
        } catch {}
    }
    throw 'The target panel did not focus its native composer.'
}

function PasteText($element, [string]$text, [IntPtr]$handle) {
    FocusComposer $element $handle
    if (-not [string]::IsNullOrWhiteSpace((ReadValue $element))) {
        throw 'The target composer already contains a draft.'
    }
    $null = [Windows.Forms.Clipboard]::GetDataObject()
    $previous = [IntPtr]::Zero
    $result = [PanelClipboard]::OleGetClipboard([ref]$previous)
    if ($result -ne 0) { throw 'The clipboard is unavailable.' }
    $sequence = $null
    try {
        [Windows.Forms.Clipboard]::SetText($text)
        $sequence = [PanelClipboard]::GetClipboardSequenceNumber()
        if ([PanelClipboard]::GetForegroundWindow() -ne $handle -or
            -not (InFrame ([Windows.Automation.AutomationElement]::FocusedElement) $element)) {
            throw 'The target panel lost keyboard focus.'
        }
        [Windows.Forms.SendKeys]::SendWait('^v')
        for ($index = 0; $index -lt 12; $index++) {
            if (MatchesMessage $element $text) { return }
            Start-Sleep -Milliseconds 100
        }
        throw 'The text in the native composer could not be confirmed. Check the draft before retrying.'
    } finally {
        if ($null -ne $sequence -and [PanelClipboard]::GetClipboardSequenceNumber() -eq $sequence) {
            [void][PanelClipboard]::OleSetClipboard($previous)
        }
        if ($previous -ne [IntPtr]::Zero) {
            [void][Runtime.InteropServices.Marshal]::Release($previous)
        }
    }
}

$attempted = $false
try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $agent = $request.agent
    $handle = [PanelClipboard]::GetForegroundWindow()
    $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
    $process = Get-Process -Id $window.Current.ProcessId
    if ($process.ProcessName -ne 'Code' -or
        $window.Current.Name.IndexOf($request.windowLabel, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
        return '{"state":"deferred","code":"window-unfocused","error":"Focus the VS Code window running Agent Panel Bridge."}'
    }

    $frameCondition = PropertyCondition ([Windows.Automation.AutomationElement]::AutomationIdProperty) 'active-frame'
    $frames = @($window.FindAll([Windows.Automation.TreeScope]::Descendants, $frameCondition) |
        Where-Object { -not $_.Current.IsOffscreen })
    $candidates = @()
    foreach ($candidate in $frames) {
        $nameMatch = $candidate.Current.Name -ceq $agent.frame
        $markerMatch = $false
        if ($null -ne $agent.contentMarker) {
            $markerCondition = PropertyCondition ([Windows.Automation.AutomationElement]::NameProperty) $agent.contentMarker
            $markerMatch = $null -ne $candidate.FindFirst([Windows.Automation.TreeScope]::Descendants, $markerCondition)
        }
        if ($nameMatch -or $markerMatch) {
            $bounds = $candidate.Current.BoundingRectangle
            $candidates += [pscustomobject]@{
                Element = $candidate
                Area = [double]$bounds.Width * [double]$bounds.Height
            }
        }
    }
    $frame = $null
    if ($candidates.Count -gt 0) {
        $selectedTabNames = @()
        $tabCondition = PropertyCondition ([Windows.Automation.AutomationElement]::ControlTypeProperty) ([Windows.Automation.ControlType]::TabItem)
        foreach ($tab in $window.FindAll([Windows.Automation.TreeScope]::Descendants, $tabCondition)) {
            if ($tab.Current.ClassName -notmatch '(?:^| )tab(?: |$)') { continue }
            try {
                if ($tab.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected) {
                    $selectedTabNames += $tab.Current.Name
                }
            } catch {}
        }
        $activeTabFrame = $null
        foreach ($candidate in $candidates) {
            if ($selectedTabNames -ccontains $candidate.Element.Current.Name) {
                $activeTabFrame = $candidate.Element
                break
            }
        }
        $focused = [Windows.Automation.AutomationElement]::FocusedElement
        $focusedFrame = $null
        if ($null -ne $focused) {
            foreach ($candidate in $candidates) {
                if (InFrame $focused $candidate.Element) {
                    $focusedFrame = $candidate.Element
                    break
                }
            }
        }
        if ($null -ne $activeTabFrame) {
            $frame = $activeTabFrame
        } elseif ($null -ne $focusedFrame) {
            $frame = $focusedFrame
        } elseif ($candidates.Count -eq 1) {
            $frame = $candidates[0].Element
        } else {
            $frame = ($candidates | Sort-Object -Property Area -Descending | Select-Object -First 1).Element
        }
    }
    if ($null -eq $frame) {
        return (ConvertTo-Json -InputObject @{state='deferred'; code='panel-hidden'; error="The $($agent.frame) panel is not visible."} -Compress)
    }
    $editCondition = PropertyCondition ([Windows.Automation.AutomationElement]::ControlTypeProperty) ([Windows.Automation.ControlType]::Edit)
    $buttonCondition = PropertyCondition ([Windows.Automation.AutomationElement]::ControlTypeProperty) ([Windows.Automation.ControlType]::Button)
    $inputMatches = {
        param($item)
        $item.Current.IsEnabled -and
        ($null -eq $agent.input -or $item.Current.Name -cmatch $agent.input) -and
        ($null -eq $agent.inputClass -or $item.Current.ClassName -cmatch $agent.inputClass)
    }
    $buttonMatches = {
        param($item)
        ($null -eq $agent.button -or $item.Current.Name -cmatch $agent.button -or
            ($request.allowQueuedFollowUp -and $null -ne $agent.queueButton -and $item.Current.Name -cmatch $agent.queueButton)) -and
        ($null -eq $agent.buttonClass -or $item.Current.ClassName -cmatch $agent.buttonClass)
    }
    $editor = UniqueElement $frame $editCondition $inputMatches
    $button = UniqueElement $frame $buttonCondition $buttonMatches
    if ($request.action -eq 'inspect') {
        $items = $frame.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
        $controls = @($items | Where-Object {
            -not $_.Current.IsOffscreen -and ($_.Current.ControlType.ProgrammaticName -match '\.(Edit|Button|Custom|Document)$') -and
            ($_.Current.IsKeyboardFocusable -or $_.Current.ControlType.ProgrammaticName -match '\.(Edit|Button)$')
        } | ForEach-Object {
            @{type=$_.Current.ControlType.ProgrammaticName; name=$_.Current.Name; class=$_.Current.ClassName; enabled=$_.Current.IsEnabled}
        })
        $shape = $null
        if ($null -ne $editor) {
            $draftValue = ReadValue $editor
            $shape = @{
                length = $draftValue.Length
                equalsLabel = ($draftValue -ceq $editor.Current.Name)
                ownTestDraft = $draftValue.StartsWith('[Agent Panel Bridge native test ')
            }
        }
        return (ConvertTo-Json -InputObject @{ frame=$frame.Current.Name; controls=$controls; composer=($null -ne $editor); send=($null -ne $button); draft=$shape } -Depth 5 -Compress)
    }
    if ($null -eq $editor) {
        return (ConvertTo-Json -InputObject @{state='failed'; code='composer-unavailable'; error="An eligible composer was not found in $($agent.frame)."} -Compress)
    }
    $busyButton = $null
    if ($null -ne $agent.busyButton) {
        $busyButton = UniqueElement $frame $buttonCondition {
            param($item)
            $item.Current.IsEnabled -and $item.Current.Name -cmatch $agent.busyButton -and
            $item.Current.ClassName -cmatch $agent.buttonClass
        }
    }
    $mayQueue = ($null -ne $busyButton -and $request.allowQueuedFollowUp -and $null -ne $agent.queueButton)
    if (($null -ne $busyButton -and -not $mayQueue) -or
        ($null -ne $agent.busyInput -and $editor.Current.Name -cmatch $agent.busyInput)) {
        return '{"state":"deferred","code":"composer-busy","error":"The target conversation is already generating a reply."}'
    }
    if ($null -eq $button -and -not $mayQueue) {
        $stopButton = UniqueElement $frame $buttonCondition {
            param($item)
            $item.Current.IsEnabled -and $item.Current.Name -cmatch '^(?:Stop|停止|Stop generating|停止生成)$'
        }
        if ($null -ne $stopButton) {
            if ($agent.input -eq '^Message input$') {
                $draft = ReadValue $editor
                if ($draft -cne '' -and -not (MatchesMessage $editor $request.text.Replace("`r`n", "`n").TrimEnd([char]10))) {
                    return '{"state":"deferred","code":"composer-draft","error":"The target composer already contains a draft."}'
                }
                $text = $request.text.Replace("`r`n", "`n").TrimEnd([char]10)
                if ((ReadValue $editor) -ceq '') { PasteText $editor $text $handle }
                if (-not (MatchesMessage $editor $text)) {
                    throw 'The text in the native composer could not be confirmed. Check the draft before retrying.'
                }
                [Windows.Forms.SendKeys]::SendWait('{ENTER}')
                return (ConvertTo-Json -InputObject @{state='submitted'; queuedInPanel=$true} -Compress)
            }
            return '{"state":"deferred","code":"composer-busy","error":"The target conversation is already generating a reply."}'
        }
        throw "The native send button was not found in $($agent.frame)."
    }
    $text = $request.text.Replace("`r`n", "`n").TrimEnd([char]10)
    $draft = ReadValue $editor
    if ($draft -cne '' -and -not (MatchesMessage $editor $text)) {
        return '{"state":"deferred","code":"composer-draft","error":"The target composer already contains a draft."}'
    }
    if ($draft -ceq '' -and $null -ne $button -and $button.Current.IsEnabled) {
        return '{"state":"deferred","code":"composer-busy","error":"The target composer is not idle."}'
    }
    if ($draft -ceq '') { PasteText $editor $text $handle }
    if (-not (MatchesMessage $editor $text)) {
        throw 'The text in the native composer could not be confirmed. Check the draft before retrying.'
    }
    for ($index = 0; $index -lt 18; $index++) {
        $button = UniqueElement $frame $buttonCondition $buttonMatches
        if ($null -ne $button -and $button.Current.IsEnabled) { break }
        if ([PanelClipboard]::GetForegroundWindow() -ne $handle) { throw 'VS Code lost focus.' }
        Start-Sleep -Milliseconds 125
    }
    if ([PanelClipboard]::GetForegroundWindow() -ne $handle) { throw 'VS Code lost focus.' }
    if ($null -ne $button -and $button.Current.IsEnabled) {
        $queuedInPanel = $null -ne $agent.queueButton -and $button.Current.Name -cmatch $agent.queueButton
        if ($agent.click) {
            $point = $button.GetClickablePoint()
            $atPoint = [Windows.Automation.AutomationElement]::FromPoint($point)
            if (-not (InFrame $atPoint $button) -or [PanelClipboard]::GetForegroundWindow() -ne $handle) {
                throw 'The native send button is obscured.'
            }
            $cursor = [Windows.Forms.Cursor]::Position
            $target = New-Object Drawing.Point([int]$point.X,[int]$point.Y)
            try {
                [Windows.Forms.Cursor]::Position = $target
                $attempted = $true
                [PanelClipboard]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
                [PanelClipboard]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
            } finally {
                if ([Windows.Forms.Cursor]::Position -eq $target) {
                    [Windows.Forms.Cursor]::Position = $cursor
                }
            }
        } else {
            $attempted = $true
            $button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
        }
    } else {
        if ($mayQueue) {
            return '{"state":"deferred","code":"composer-busy","error":"Codex has not exposed its native Queue button yet."}'
        }
        throw 'The native send button did not become available. The message is still a draft.'
    }
    $submitted = ConvertTo-Json -InputObject @{state='submitted'; queuedInPanel=$queuedInPanel} -Compress
    $header = $text.Split([char]10)[0]
    $textCondition = PropertyCondition ([Windows.Automation.AutomationElement]::ControlTypeProperty) ([Windows.Automation.ControlType]::Text)
    for ($index = 0; $index -lt 26; $index++) {
        Start-Sleep -Milliseconds 150
        $editor = UniqueElement $frame $editCondition $inputMatches
        if ($null -ne $editor -and (ReadValue $editor) -ceq '') {
            return $submitted
        }
        $visibleText = $frame.FindAll([Windows.Automation.TreeScope]::Descendants, $textCondition)
        foreach ($part in $visibleText) {
            if ($part.Current.Name.Contains($header) -and ($null -eq $editor -or -not (InFrame $part $editor))) {
                return $submitted
            }
        }
    }
    '{"state":"unconfirmed","error":"The send button ran, but the composer did not clear. Check the native panel before retrying."}'
} catch {
    $state = if ($attempted) { 'unconfirmed' } else { 'failed' }
    ConvertTo-Json -InputObject @{state=$state; error=$_.Exception.Message} -Compress
}
