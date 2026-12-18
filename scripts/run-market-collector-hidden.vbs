Option Explicit

Dim encoded, pattern, matches, filesystem, shell, powershellPath, command, result
If WScript.Arguments.Count <> 1 Then WScript.Quit 2
encoded = WScript.Arguments(0)
If Len(encoded) = 0 Or (Len(encoded) Mod 4) <> 0 Then WScript.Quit 2
Set pattern = New RegExp
pattern.Pattern = "^[A-Za-z0-9+/]+={0,2}$"
Set matches = pattern.Execute(encoded)
If matches.Count <> 1 Then WScript.Quit 2
If matches(0).Value <> encoded Then WScript.Quit 2

Set filesystem = CreateObject("Scripting.FileSystemObject")
powershellPath = filesystem.BuildPath(filesystem.GetSpecialFolder(0).Path, "System32\WindowsPowerShell\v1.0\powershell.exe")
If Not filesystem.FileExists(powershellPath) Then WScript.Quit 1
Set shell = CreateObject("WScript.Shell")
command = Chr(34) & powershellPath & Chr(34) & " -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand " & encoded

' Wait for PowerShell so Task Scheduler keeps IgnoreNew and timeout behavior,
' and return the wrapper's exit status rather than reporting launch success.
On Error Resume Next
result = shell.Run(command, 0, True)
If Err.Number <> 0 Then WScript.Quit 1
On Error GoTo 0
WScript.Quit result
