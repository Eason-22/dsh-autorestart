@echo off
rem ---------------------------------------------------------------------------
rem dsh-autorestart - launcher for the out-of-DSH rescue console.
rem
rem THIS FILE MUST STAY PURE ASCII. cmd.exe reads a batch file with the
rem console code page, and this repository checks text files out with LF
rem endings. Measured on this machine: one UTF-8 Chinese line in a batch
rem file came out as "<garbage> is not recognized as an internal or external
rem command", and a Chinese echo line produced NO output at all. So the
rem Chinese hint below is handed to PowerShell as a base64 UTF-16 command,
rem and an ASCII line is printed next to it - the user is never left with a
rem window that says nothing.
rem
rem Node lookup order:
rem   1. %DSH_DESKTOP_NODE_EXECUTABLE% (exported by the desktop app)
rem   2. the runtime that ships inside the installation
rem   3. node.exe on PATH
rem None of them found -> print a Chinese hint and exit with code 1.
rem ---------------------------------------------------------------------------
setlocal EnableExtensions
set "NODE_EXE="

rem 1) the node the desktop app exported
if defined DSH_DESKTOP_NODE_EXECUTABLE if exist "%DSH_DESKTOP_NODE_EXECUTABLE%" set "NODE_EXE=%DSH_DESKTOP_NODE_EXECUTABLE%"

rem 2) the runtime inside the installation
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
if not defined NODE_EXE if exist "%PROGRAMFILES%\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe" set "NODE_EXE=%PROGRAMFILES%\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"

rem 3) node.exe on PATH (expands to nothing when it is not there)
if not defined NODE_EXE for %%I in (node.exe) do if not defined NODE_EXE set "NODE_EXE=%%~$PATH:I"

if not defined NODE_EXE goto :nonode

"%NODE_EXE%" "%~dp0rescue-server.mjs" %*
set "EXITCODE=%ERRORLEVEL%"
if not "%EXITCODE%"=="0" (
  echo.
  echo The rescue server exited with code %EXITCODE%.
)
exit /b %EXITCODE%

:nonode
echo.
echo No Node runtime was found, so the rescue console cannot start.
echo Install Node.js, or repair the DeepSeek Harness installation
echo (it ships one at resources\runtime\primary-runtime\dependencies\node\bin\node.exe),
echo then run this file again.
rem The Chinese hint goes through PowerShell, addressed by its absolute path so
rem that it is found even when PATH is broken.
set "PS_EXE=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS_EXE%" set "PS_EXE="
if not defined PS_EXE for %%I in (powershell.exe) do if not defined PS_EXE set "PS_EXE=%%~$PATH:I"
if defined PS_EXE "%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -EncodedCommand WwBDAG8AbgBzAG8AbABlAF0AOgA6AE8AdQB0AHAAdQB0AEUAbgBjAG8AZABpAG4AZwA9AFsAVABlAHgAdAAuAEUAbgBjAG8AZABpAG4AZwBdADoAOgBVAFQARgA4ADsAIABXAHIAaQB0AGUALQBIAG8AcwB0ACAAIgB+Yg1OMFIgAE4AbwBkAGUAIADQj0yI9mUM/1Fl9GPwU3eNDU5lZwIwIgA7ACAAVwByAGkAdABlAC0ASABvAHMAdAAgACIA94tueKSLIABEAGUAZQBwAFMAZQBlAGsAIABIAGEAcgBuAGUAcwBzACAAiVvFiIxbdGUM/xZiBYBIUYlbxYggAE4AbwBkAGUALgBqAHMAIACNUcxT+1EsZ4dl9k4CMCIAOwA=
echo.
pause
exit /b 1
