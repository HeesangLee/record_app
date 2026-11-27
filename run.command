#!/bin/bash
# 맥 Finder 에서 더블클릭으로 실행하는 파일 (run.sh 를 실행)
cd "$(dirname "$0")" || exit 1
exec /bin/bash ./run.sh "$@"
