' Starts mcp\start-mcp.cmd without a window (used from the Windows Startup folder).
Set shell = CreateObject("WScript.Shell")
Set fs = CreateObject("Scripting.FileSystemObject")
root = shell.Environment("PROCESS")("LH_MCP_ROOT")
If root = "" Then root = fs.GetParentFolderName(fs.GetParentFolderName(WScript.ScriptFullName))
launcher = fs.BuildPath(root, "mcp\start-mcp.cmd")
shell.Run Chr(34) & launcher & Chr(34), 0, False
