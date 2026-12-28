' Double-click to start Telegram Drive directly in the background (no terminal window to accidentally close).
Option Explicit
Dim shell, fso, dir, electronExe
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
electronExe = dir & "\node_modules\electron\dist\electron.exe"
shell.CurrentDirectory = dir
shell.Run """" & electronExe & """ """ & dir & """", 1, False
