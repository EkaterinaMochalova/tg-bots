' Runs the bots without a console window: wscript //B run.vbs "<node.exe>"
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir
WScript.Quit sh.Run("""" & WScript.Arguments(0) & """ """ & dir & "\bots.mjs""", 0, True)
