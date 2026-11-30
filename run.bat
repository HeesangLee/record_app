@echo off
chcp 65001 >nul
rem 업무기록앱 실행: 처음이면 가상환경을 만들고, 필요한 패키지를 확인·설치한 뒤 서버를 켜고 브라우저를 연다
rem 패키지 설치는 app\install.py 가 맡는다 (컴파일 안 함, 회사 패키지 서버에서 실패하면 PyPI 로 다시, 기록은 logs\install.log)
cd /d "%~dp0"

if exist ".venv\Scripts\python.exe" goto install
echo [처음 실행] 가상환경을 만듭니다.
rem Python 고르기: 확인된 버전을 먼저(3.13 → 3.14 → 3.12 → 3.11 → 3.10), 없으면 py -3 / python 중 3.10 이상
for %%v in (3.13 3.14 3.12 3.11 3.10) do (
  if not exist ".venv\Scripts\python.exe" py -%%v -m venv .venv >nul 2>&1
)
if not exist ".venv\Scripts\python.exe" (
  py -3 -c "import sys; sys.exit(sys.version_info < (3, 10))" >nul 2>&1 && py -3 -m venv .venv
)
if not exist ".venv\Scripts\python.exe" (
  python -c "import sys; sys.exit(sys.version_info < (3, 10))" >nul 2>&1 && python -m venv .venv
)
if not exist ".venv\Scripts\python.exe" goto nopython

:install
".venv\Scripts\python.exe" -m app.install
if errorlevel 1 goto installfail
if not exist "app\static\index.html" goto noui
".venv\Scripts\python.exe" -m app %*
if errorlevel 1 pause
exit /b

:nopython
echo.
echo Python 3.10 이상을 찾을 수 없습니다.
echo   python.org 에서 Python 3.13 (64비트, Windows installer)을 받아 설치하세요.
echo   설치 첫 화면에서 "Add python.exe to PATH" 를 체크한 뒤 이 파일을 다시 실행하면 됩니다.
pause
exit /b 1

:installfail
echo.
echo 문제를 해결한 뒤 이 파일을 다시 실행하면 이어서 설치합니다.
pause
exit /b 1

:noui
echo 화면 파일 app\static\index.html 이 없습니다. web 폴더에서 npm install 후 npm run build 를 실행하세요.
pause
exit /b 1
