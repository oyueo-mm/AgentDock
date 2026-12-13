@echo off
chcp 65001 >nul
setlocal
rem AgentDock first-time setup / update. Double-click this file.
:start
where node >nul 2>nul
if errorlevel 1 goto nonode
node -e "process.exit(+process.versions.node.split('.')[0]>=18?0:1)"
if errorlevel 1 goto nonode
node "%~dp0agentdock-update.mjs" setup %*
set "AD_RC=%errorlevel%"
echo.
pause
exit /b %AD_RC%

:nonode
if exist "%ProgramFiles%\nodejs\node.exe" if not defined AD_PATH_FIXED (
  set "AD_PATH_FIXED=1"
  set "PATH=%ProgramFiles%\nodejs;%PATH%"
  goto start
)
echo Node.js 18 이상이 필요합니다.
where winget >nul 2>nul
if errorlevel 1 goto manual
choice /c YN /m "winget으로 Node.js LTS를 설치할까요"
if errorlevel 2 goto manual
winget install -e --id OpenJS.NodeJS.LTS
set "AD_PATH_FIXED="
goto nonode_retry

:nonode_retry
if exist "%ProgramFiles%\nodejs\node.exe" (
  set "PATH=%ProgramFiles%\nodejs;%PATH%"
  goto start
)
echo 설치가 끝나지 않았습니다. 설치 후 이 파일을 다시 실행하세요.
pause
exit /b 1

:manual
echo https://nodejs.org 에서 LTS 버전을 설치한 뒤 이 파일을 다시 실행하세요.
start "" https://nodejs.org/
pause
exit /b 1
