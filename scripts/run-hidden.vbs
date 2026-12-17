' Starts the AI Command Center companion with no window (used at Windows login).
' It logs to data\companion.log and exits quietly if it is already running.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
sh.Run "cmd /c node companion\server.js", 0, False
