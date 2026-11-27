@echo off
chcp 65001 >nul
rem 업무기록앱 실행: 처음이면 가상환경을 만들고 패키지를 설치한 뒤 서버를 켜고 브라우저를 연다
cd /d "%~dp0"

if exist ".venv\Scripts\python.exe" goto run
echo [처음 실행] 가상환경을 만들고 필요한 패키지를 설치합니다. 1~2분 걸릴 수 있습니다.
py -3 -m venv .venv 2>nul
if not exist ".venv\Scripts\python.exe" python -m venv .venv
if not exist ".venv\Scripts\python.exe" goto nopython
".venv\Scripts\python.exe" -m pip install --disable-pip-version-check -q -r requirements.txt
if errorlevel 1 goto pipfail

:run
rem requirements.txt 가 바뀌었으면(업데이트 후) 필요한 패키지를 추가 설치
fc /b requirements.txt .venv\pkgs.stamp >nul 2>&1
if errorlevel 1 (
  echo 필요한 패키지를 확인·설치합니다...
  ".venv\Scripts\python.exe" -m pip install --disable-pip-version-check -q -r requirements.txt
  if errorlevel 1 goto pipfail2
  copy /y requirements.txt .venv\pkgs.stamp >nul
)
if not exist "app\static\index.html" goto noui
".venv\Scripts\python.exe" -m app %*
if errorlevel 1 pause
exit /b

:nopython
echo Python을 찾을 수 없습니다. Python 3.10 이상을 설치한 뒤 다시 실행하세요.
pause
exit /b 1

:pipfail
echo 패키지 설치에 실패했습니다. 인터넷 연결 또는 회사 프록시 설정을 확인하세요.
rmdir /s /q .venv
pause
exit /b 1

:pipfail2
echo 패키지 설치에 실패했습니다. 인터넷 연결 또는 회사 프록시 설정을 확인하세요.
pause
exit /b 1

:noui
echo 화면 파일 app\static\index.html 이 없습니다. web 폴더에서 npm install 후 npm run build 를 실행하세요.
pause
exit /b 1
