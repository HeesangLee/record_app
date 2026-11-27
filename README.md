# 업무기록앱 (record_app)

md 파일로 업무 기록을 남기는 로컬 앱입니다. 브라우저에서 Notion처럼 쓰고, 저장은 순수 md 파일로 합니다.
기록 폴더는 Claude 같은 AI가 읽고 정리하기 좋은 구조로 만들어집니다.

- Windows · macOS 지원 (Python 3.10 이상)
- 서버: FastAPI, 화면: TipTap 편집기, 검색: SQLite FTS5
- 기록 원본은 언제나 md 파일입니다. 검색 인덱스는 지워도 다시 만들어집니다.

## 설치

### 1) 준비물
- **Python 3.10 이상**
  - Windows: python.org에서 설치할 때 "Add python.exe to PATH"를 체크합니다.
  - 맥: python.org 설치 파일 또는 `brew install python`을 씁니다. 맥에 기본으로 들어 있는 3.9는 쓸 수 없습니다.
- **Git** (권장): 앱 업데이트와 노트 백업에 씁니다.
  - Windows: git-scm.com에서 설치합니다.
  - 맥: 터미널에서 `xcode-select --install`을 실행합니다.

### 2) 받기
**git으로 받기 (권장)**:
```
git clone https://github.com/<계정>/record_app.git
```
또는 GitHub 페이지에서 **Code → Download ZIP**으로 받아 원하는 곳에 압축을 풉니다.
맥에서 zip으로 받았다면, 처음 실행할 때 보안 경고가 나오면 `run.command`를 우클릭 → 열기를 선택합니다.

### 3) 실행
- Windows: `run.bat`을 더블클릭합니다.
- 맥: `run.command`를 더블클릭하거나, 터미널에서 `./run.sh`를 실행합니다.

처음 실행할 때 가상환경(.venv)을 만들고 패키지를 설치합니다(1~2분). 끝나면 브라우저가 자동으로 열립니다.
검은 창(터미널)이 서버이므로, 앱을 쓰는 동안 닫지 마세요.

## 설정 (`config.json`, PC마다 따로)
처음 실행하면 만들어집니다. 앱의 ⚙ 설정에서도 바꿀 수 있습니다.

| 항목 | 뜻 |
|---|---|
| `records_dir` | 기록 폴더. 기본값은 `문서/records` |
| `port` | 서버 포트. 기본값은 8770 |
| `update_repo` / `update_branch` | 업데이트를 받을 GitHub 저장소(`계정/record_app`)와 브랜치 |
| `update_check` | 켤 때 새 버전을 확인할지 |
| `backup_remote` / `backup_branch` / `backup_auto` | 노트 백업 설정 (아래 참고) |

예시는 `config.example.json`에 있습니다.

## 업데이트
앱을 켤 때 GitHub의 최신 버전과 비교하고, 새 버전이 있으면 화면 위에 알림이 뜹니다.
설정 → [업데이트 확인]으로 직접 확인할 수도 있습니다.

[업데이트]를 누르면 다음 순서로 진행됩니다.
1. 쓰던 내용을 저장합니다.
2. 새 파일을 받습니다.
3. 앱을 다시 시작합니다. 필요한 패키지가 바뀌었으면 자동으로 설치합니다.

기록 폴더, `config.json`, `.venv`, `logs`는 건드리지 않습니다.

받은 방식에 따라 업데이트 방법이 다릅니다.
- **git으로 받은 폴더**: `git fetch` 후 fast-forward로 갱신합니다. 그 PC에서 코드를 고치고 아직 커밋·push하지 않았다면, 덮어쓰지 않고 안내만 합니다.
- **zip으로 받은 폴더**: GitHub에서 최신 zip을 받아 덮어씁니다.

## 노트 백업 (선택)
설정 → [백업 설정…]에서 기록 폴더 전체를 별도의 git 저장소로 올려 보관합니다.

- **저장소**: GitHub에 **비공개(Private)** 저장소를 하나 만들고, 그 주소를 넣습니다.
- **브랜치**: 비워 두면 PC 이름(`backup-<PC이름>`)을 씁니다. 여러 PC가 같은 저장소에 올려도 서로 덮어쓰지 않습니다.
- **올리기만 합니다**: 다른 PC의 기록을 받아 합치는 동기화는 하지 않습니다.
- **제외 항목**: 검색 인덱스(`.index`)와 휴지통(`.trash`)은 올리지 않습니다.
- **인증**: 둘 중 하나를 씁니다.
  - HTTPS 주소: 처음 올릴 때 Git Credential Manager가 GitHub 로그인 창을 띄웁니다.
  - SSH 주소: `ssh-keygen -t ed25519`로 만든 공개키를 그 저장소의 **Deploy key**로 등록하고, 쓰기를 허용합니다. 키가 유출되어도 그 저장소에만 영향이 갑니다.
- **자동 백업**: 끔 / 1시간마다 / 하루 한 번 중에서 고릅니다. 기본값은 끔입니다.

## 개발
```
cd web && npm install && npm run dev      # 화면 개발 (vite)
cd web && npm run build                   # app/static 으로 빌드 — web 을 고쳤으면 커밋 전에 꼭 실행
python -m pip install -r requirements-dev.txt
python -m pytest -q
python -m app --config test_data/config.json --no-browser   # 테스트용 기록 폴더로 실행
```
- 이 앱은 node 없이 `app/static`(빌드 결과)으로 동작합니다. 그래서 빌드 결과도 저장소에 함께 커밋합니다.
- 공개 저장소이므로 실제 업무 기록, 회사·거래처 이름, 토큰은 코드·문서·테스트에 넣지 않습니다.
- 운영체제별 처리는 `app/osutil.py`에 모아 둡니다.
