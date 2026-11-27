---
description: summary가 빈 문서에 한 줄 요약 채우기 (확인 후 진행)
argument-hint: "(선택) 태그로 범위 좁히기"
---
`notes/`에서 frontmatter의 `summary`가 비어 있는 문서에 한 줄 요약을 채워줘. 범위 조건: $ARGUMENTS (비어 있으면 전체). CLAUDE.md의 summary 규칙을 따른다.

1. 먼저 대상 문서 목록과 각 문서에 넣을 요약안(60자 이내)을 표로 보여 주고, **내가 확인하기 전에는 파일을 고치지 않는다.**
2. 확인을 받으면 `summary:` 줄만 고친다. 본문, 다른 frontmatter 항목, `updated`는 그대로 둔다.
3. 이미 summary가 있는 문서는 절대 수정하지 않는다.
4. 끝나면 고친 파일 수를 알려준다.
