@echo off
rem Runs the sbx CLI from cmd.exe: sbx up alpha
node "%~dp0node_modules\tsx\dist\cli.mjs" "%~dp0packages\cli\src\main.ts" %*
