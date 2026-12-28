' Silent background startup launcher for Telegram Drive.
' Starts in the Windows system tray and automatically mounts T:\ in File Explorer.
Option Explicit
Dim shell, fso, dir, electronExe
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
electronExe = dir & "\node_modules\electron\dist\electron.exe"
shell.CurrentDirectory = dir
shell.Run """" & electronExe & """ """ & dir & """ --hidden", 0, False
