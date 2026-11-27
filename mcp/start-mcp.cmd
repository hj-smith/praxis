@echo off
rem set "LH_MCP_DISABLE_LEGACY=1"
rem LearnHarness MCP (Streamable HTTP on 127.0.0.1:3790, exposed by tailscale funnel :10000). Restarts itself if it exits.
chcp 65001 >nul
cd /d "%~dp0.."
set "TSX_TSCONFIG_PATH=%~dp0..\tsconfig.json"
set "LOGDIR=%USERPROFILE%\.learnharness-mcp"
if not exist "%LOGDIR%" mkdir "%LOGDIR%"
if exist "%~dp0start-mcp.local.cmd" call "%~dp0start-mcp.local.cmd"
:loop
node node_modules\tsx\dist\cli.mjs mcp\learnharness-mcp.ts >> "%LOGDIR%\mcp.log" 2>&1
rem 75 = port 3790 is already served by another instance: leave that one running.
if "%errorlevel%"=="75" exit /b 0
ping -n 6 127.0.0.1 >nul
goto loop
