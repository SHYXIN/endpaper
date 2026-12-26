@echo off
set ELECTRON_RUN_AS_NODE=1
"%~dp0..\Endpaper.exe" "%~dp0app.asar.unpacked\dist\mcp\cli.cjs" %*
