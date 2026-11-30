# record_app — 업무기록앱

md 파일 기반 로컬 기록 앱. 기획 전체는 `docs/01_기획서.md`, 진행 기록은 `docs/02_진행상황.md`, 화면 시안은 `docs/mockup/`(레이아웃 참고용).
**작업 전 반드시 `docs/01_기획서.md`를 읽을 것.** 기획서의 "확정" 항목은 임의로 바꾸지 말고, 바꿔야 하면 먼저 사용자에게 묻는다.

## 환경
- Windows · macOS 모두 지원 (Python 3.10+). 개발도 두 OS에서 번갈아 하며 GitHub 공개 저장소에 커밋한다.
- 구성: FastAPI 서버 + 브라우저 단일 페이지 UI(web/, Vite 빌드 → app/static), SQLite(FTS5 trigram) 인덱스
- 데이터 원본은 항상 md 파일. DB(`records/.index/index.db`)는 언제든 md에서 재생성 가능해야 함
- 실행: Windows `run.bat`, 맥 `run.command`(Finder 더블클릭) 또는 `./run.sh` → 서버 시작 → 브라우저 자동 열림
- PC별 설정은 `config.json`(git 제외, 예시는 `config.example.json`). 기록 폴더 기본값: 문서/records
- 운영체제별 차이(파일 열기, 선택 창, 다시 시작, PDF용 브라우저)는 `app/osutil.py`에 모은다. 다른 곳에 `os.startfile`·`explorer` 등을 직접 쓰지 않는다.

## 두 PC 동기화 (회사 Windows · 개인 맥, 번갈아 작업)
- **코드 수정 전**: `git fetch origin` → `git status`.
  - 수정 파일 없이 뒤처지기만 했으면 `git pull --ff-only`를 바로 실행한다 (묻지 않아도 됨).
  - 커밋 안 한 수정, push 안 한 커밋, 갈라진 이력이 있으면 멈추고 사용자에게 묻는다.
- pull 뒤 `requirements*.txt`가 바뀌었으면 `.venv`에 다시 설치, `web/package-lock.json`이 바뀌었으면 `web/`에서 `npm ci`.
- **커밋 전**: 다시 `git fetch`, 뒤처졌으면 먼저 pull(ff-only) 후 아래 확인 항목을 진행한다.
- 작업을 마칠 때 `docs/02_진행상황.md` 갱신과 커밋·push를 제안해 다른 PC에서 이어서 할 수 있게 한다.
- **개선 제안·작업 계획은 대화에만 두지 않는다** (대화 기록은 PC마다 따로라 다른 PC에서 안 보임).
  - 개선안을 제안하면 사용자가 고른 것을 `docs/02_진행상황.md`의 "개선 제안" 칸에 `- [ ]` 목록으로 바로 적는다 (제안 날짜, 한 줄 설명, 고른 것/보류).
  - 사용 중 찾은 버그·불편은 `docs/02_진행상황.md`의 "버그·개선 요청" 칸에 적는다.
  - 작업을 시작하면 "진행 중", 끝나면 체크하고 "완료 기록" 맨 아래(날짜순)로 옮긴다.
  - 덜 끝난 코드는 main이 아닌 작업 브랜치(예: `wip/기능이름`)에 커밋·push하고, 그 브랜치 이름을 진행상황.md에 적는다 (main은 사용자 PC 업데이트로 바로 나가므로).

## 커밋 전 확인 (공개 저장소)
- `web/`을 고쳤으면 `cd web && npm run build` 로 `app/static`을 다시 만들어 **함께 커밋**한다 (사용자 PC는 node 없이 app/static을 그대로 씀).
- `python -m pytest -q` 통과 확인.
- 패키지를 추가·삭제하거나 버전을 올렸으면 README "사용하는 부품과 버전" 표도 고친다 (필수는 `requirements.txt`, 설치 실패해도 되는 것은 `requirements-optional.txt`).
- 공개 저장소이므로 실제 업무 기록, 회사·거래처·프로젝트 이름, 개인 경로, 토큰을 코드·문서·테스트에 넣지 않는다. 예시는 `A사`, `ProjA` 같은 가상의 이름을 쓴다.
- 사용자 PC는 GitHub `main` 브랜치의 최신 커밋을 앱 안 [업데이트]로 받는다 → main에는 동작하는 상태만 올린다.

## 규칙
- Windows·맥 경로, 한글 파일명(맥은 NFD로 들어올 수 있어 NFC로 맞춤), UTF-8 처리 주의
- 사용자 데이터(records) 삭제·덮어쓰기 동작은 테스트용 별도 폴더에서 검증 (`python -m app --config test_data/config.json`)
- 각 기능 완료 시 사용자에게 동작 확인을 받고 다음으로 진행
