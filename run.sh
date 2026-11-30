#!/bin/bash
# 업무기록앱 실행 (맥·리눅스): 처음이면 가상환경을 만들고, 필요한 패키지를 확인·설치한 뒤 서버를 켜고 브라우저를 연다
# 패키지 설치는 app/install.py 가 맡는다 (컴파일 안 함, 회사 패키지 서버에서 실패하면 PyPI 로 다시, 기록은 logs/install.log)
cd "$(dirname "$0")" || exit 1
PY=.venv/bin/python

pause_exit() { read -r -p "Enter 를 누르면 닫힙니다… " _; exit "${1:-1}"; }

find_python() {
  # 3.10 이상이 필요하다 (맥 기본 python3 은 3.9 일 수 있음). 확인된 버전을 먼저 고른다
  for c in python3.13 python3.14 python3.12 python3.11 python3.10 python3 python; do
    if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
      command -v "$c"; return 0
    fi
  done
  return 1
}

if [ ! -x "$PY" ]; then
  echo "[처음 실행] 가상환경을 만듭니다."
  PYTHON=$(find_python) || { echo "Python 3.10 이상을 찾을 수 없습니다. https://www.python.org 에서 Python 3.13 을 설치하거나 'brew install python' 후 다시 실행하세요."; pause_exit 1; }
  "$PYTHON" -m venv .venv || { echo "가상환경을 만들지 못했습니다."; pause_exit 1; }
fi

if ! "$PY" -m app.install; then
  echo
  echo "문제를 해결한 뒤 다시 실행하면 이어서 설치합니다."
  pause_exit 1
fi

if [ ! -f app/static/index.html ]; then
  echo "화면 파일 app/static/index.html 이 없습니다. web 폴더에서 npm install && npm run build 를 실행하세요."
  pause_exit 1
fi

exec "$PY" -m app "$@"
