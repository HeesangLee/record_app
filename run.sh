#!/bin/bash
# 업무기록앱 실행 (맥·리눅스): 처음이면 가상환경을 만들고 패키지를 설치한 뒤 서버를 켜고 브라우저를 연다
cd "$(dirname "$0")" || exit 1
PY=.venv/bin/python

pause_exit() { read -r -p "Enter 를 누르면 닫힙니다… " _; exit "${1:-1}"; }

find_python() {
  # 3.10 이상이 필요하다 (맥 기본 python3 은 3.9 일 수 있음)
  for c in python3.13 python3.12 python3.11 python3.10 python3 python; do
    if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
      command -v "$c"; return 0
    fi
  done
  return 1
}

if [ ! -x "$PY" ]; then
  echo "[처음 실행] 가상환경을 만들고 필요한 패키지를 설치합니다. 1~2분 걸릴 수 있습니다."
  PYTHON=$(find_python) || { echo "Python 3.10 이상을 찾을 수 없습니다. https://www.python.org 에서 설치하거나 'brew install python' 후 다시 실행하세요."; pause_exit 1; }
  "$PYTHON" -m venv .venv || { echo "가상환경을 만들지 못했습니다."; pause_exit 1; }
  if ! "$PY" -m pip install --disable-pip-version-check -q -r requirements.txt; then
    echo "패키지 설치에 실패했습니다. 인터넷 연결 또는 프록시 설정을 확인하세요."
    rm -rf .venv; pause_exit 1
  fi
  cp requirements.txt .venv/pkgs.stamp
fi

# requirements.txt 가 바뀌었으면(업데이트 후) 필요한 패키지를 추가 설치
if ! cmp -s requirements.txt .venv/pkgs.stamp; then
  echo "필요한 패키지를 확인·설치합니다..."
  "$PY" -m pip install --disable-pip-version-check -q -r requirements.txt || { echo "패키지 설치에 실패했습니다."; pause_exit 1; }
  cp requirements.txt .venv/pkgs.stamp
fi

if [ ! -f app/static/index.html ]; then
  echo "화면 파일 app/static/index.html 이 없습니다. web 폴더에서 npm install && npm run build 를 실행하세요."
  pause_exit 1
fi

exec "$PY" -m app "$@"
