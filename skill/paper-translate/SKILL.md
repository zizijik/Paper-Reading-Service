---
name: paper-translate
description: 논문 대조 읽기 웹앱(D:/PRes/paper-reader)에 올린 논문을 Claude Code가 직접 구조 검수·한국어 번역·아웃라인별 요약까지 해서 앱에 저장한다. "논문 번역해줘", "paper-reader 논문 번역/요약", "/paper-translate" 같은 요청에 사용. API 키 없이 Claude Code 세션이 번역 엔진 역할을 한다.
---

# 논문 번역·요약 (paper-reader 앱용)

웹앱이 화면(원문 PDF와 번역 대조, 하이라이트, 동기화)을 맡고, 이 스킬은 **번역 품질·구조 검수·요약**을 맡는다.
결과는 앱 데이터베이스에 바로 저장되며, 앱 화면은 몇 초 안에 자동으로 갱신된다.

## 준비

- 앱 폴더: `APP=D:/PRes/paper-reader` — 모든 명령은 이 폴더에서 `npx tsx server/cli.ts <명령>`으로 실행한다.
- 작업 파일(JSON)은 `D:/PRes/paper-reader/data/skill-work/<doc앞8자>/`에 쓴다(없으면 만든다). 원본 PDF와 `data/originals`는 절대 수정하지 않는다.
- 패키지가 없으면(`node_modules` 없음) 먼저 `npm.cmd install`을 실행한다.
- CLI 출력은 JSON이다. 큰 출력은 필요한 부분만 본다.

## 절차

1. **문서 고르기**: `list`. 사용자가 논문을 특정하지 않았고 후보가 여럿이면 제목 목록을 보여 주고 물어본다. 문서 id는 앞 8자만 써도 된다.
2. **예약**: `claim <doc>` — 백그라운드 엔진(로컬 모델/API)이 이 문서를 건드리지 않게 한다. 백그라운드 엔진은 Claude Code 번역을 덮어쓰지 않는다.
3. **파악**: `info <doc>` — 목차, 페이지(인쇄 쪽 번호), `pdf_path`, 요약 대상 절을 확인한다.
4. **구조 검수** (원본에서 깨진 곳 바로잡기)
   - `issues <doc>`로 후보(수식, 표, OCR 불확실, 쪽·단을 넘어 이어 붙인 문단, 짧은 조각)를 받는다.
   - 해당 쪽만 Read 도구로 PDF를 직접 본다: `Read(file_path=<pdf_path>, pages="3-4")`(한 번에 최대 20쪽).
   - 고칠 것을 JSON 배열로 써서 `fix <doc> <file>`로 저장한다.
     - 수식 블록: `{"target":"block","id":"b13","kind":"equation","text":"k = \\frac{q'' L}{\\Delta T} \\quad (1)","note":"LaTeX"}`
     - 표 블록: Markdown 표로 행·열을 PDF 그대로 재구성(`kind":"table"`). 병합 셀은 note에 설명.
     - OCR 문장: PDF 이미지에서 **분명히 읽히는 경우에만** 고친 원문을 `{"target":"sentence","id":"s12","kind":"ocr","text":"...","note":"Lakoratory→Laboratory"}`로. 읽을 수 없으면 고치지 말고 note만 남기지도 않는다(앱이 이미 확인 필요로 표시함).
     - 이어 붙인 문단·읽기 순서가 실제로 틀렸으면 `{"target":"block","id":"b25","kind":"order","text":"<올바른 순서 설명>","note":"..."}`.
   - 추측으로 내용을 만들지 않는다. 확인한 것만 고친다.
5. **용어집**: `excerpt <doc>`를 읽고 이 논문의 핵심 전문용어 20~60개와 해당 분야 한국어 표준 용어를 정해 `glossary <doc> <terms.json>`(`[{"term":"strain amplitude","ko":"변형률 진폭"}]`)으로 저장한다. 표준 역어가 불분명하면 분야에서 통용되는 표기를 쓰고, 근거 없이 새 말을 만들지 않는다.
6. **번역 반복** (읽는 위치부터)
   - `next <doc>` → `sentences`(id, kind, text), `preceding_context`, `glossary`를 받는다. `--limit`/`--chars`로 묶음 크기를 조절할 수 있다(기본 40문장/7000자).
   - 아래 **번역 규칙**대로 번역해 `{"translations":[{"id":"s14","ko":"...","uncertain":false,"note":""}],"new_terms":[{"term":"...","ko":"..."}]}` 파일로 쓰고 `save <doc> <file>`.
   - `save` 결과의 `check`(수치·인용 번호가 번역에 없음)를 반드시 확인한다. 실제 누락이면 고쳐서 해당 문장만 다시 `save`한다. 원문 표기와 달라 생긴 오탐(예: `10^4`를 `10⁴`로 씀)이면 원문 표기 그대로 고쳐 다시 저장한다.
   - `remaining`이 0이 될 때까지 반복한다. 몇 묶음마다 사용자에게 진행 상황을 한 줄로 알린다. 사용자가 일부 절만 원하면 그 절까지만 한다.
7. **요약** (아웃라인별 + 전체)
   - `targets <doc>` → 절 목록. 각 절마다 `section <doc> <node>`로 문장(원문·번역)을 받아 **요약 규칙**대로 JSON을 쓰고 `save-summary <doc> <node> <file>`.
   - 마지막에 `__overall__`(전체 요약)에는 `keyPoints`(핵심 3~5개)와 `keyNumbers`(주요 수치 표)를 반드시 넣는다.
   - `save-summary`가 돌려준 `warnings`(근거 없음, 수치를 근거 문장에서 못 찾음)를 고쳐 다시 저장한다.
8. **마무리**: `status <doc>`로 확인하고, 사용자에게 번역 문장 수, 검수로 고친 곳, 요약한 절, 남은 확인 필요 항목을 짧게 보고한다. 앱 화면은 자동 갱신된다(안 보이면 새로고침). 예약은 유지한다. 백그라운드 엔진으로 되돌리려면 `release <doc>`.

## 번역 규칙

- 영어(원문) → 자연스러운 학술 한국어, 평서문 "~다"체. **생략·요약·추가·문장 합치기·나누기 금지.** 입력 id마다 정확히 하나의 번역.
- **그대로 보존**: 모든 숫자·부호·범위·단위(환산·반올림 금지), 변수·기호(`k_eff`, `R_b`, `φ`, `ΔT`), 위·아래첨자 표기(`10^4`, `R_b`는 원문 표기 그대로), 식 번호, 인용 표시(`[3]`, `[1, 2]`, `(Smith et al., 2020)`), 그림·표·식·절 번호. 라벨만 번역: Fig. 1 → 그림 1, Table 2 → 표 2, Eq. (2) → 식 (2), Section 5 → 5절.
- **확실성·인과 수준 유지**: may, suggest, is consistent with, attribute part of, cannot be excluded 같은 단서는 그대로 살린다. 상관을 인과로, 가설을 결론으로 바꾸지 않는다. 실험 조건·물성치를 추정해 덧붙이지 않는다.
- **고유명사는 원문 그대로**: 사람·기관·대학·회사·제품·브랜드·소프트웨어·장비 이름, 이름이 붙은 법칙·모델·분포·식(Fourier 법칙, Weibull 분포), 데이터셋·학술지·규격(ASTM D638), 약어(FEM, DFT, XRD)는 번역하거나 한글로 음차하지 않고 원문 철자대로 둔다. 주변의 일반 단어만 번역한다("ANSYS software" → "ANSYS 소프트웨어"). 용어집에도 넣지 않는다.
- **용어 일관성**: 용어집 역어를 그대로 쓴다. 용어집에 없는 중요한 전문용어는 이 문서에서 처음 나올 때 한 번만 "한국어(원어)"로 쓰고 `new_terms`에 추가한다. 이미 용어집에 있는 용어에는 괄호를 달지 않는다.
- **제목**: 절 번호는 그대로 두고 제목만 번역("2.1. Specimen preparation" → "2.1. 시편 준비"). 표준 절 이름은 서론·재료 및 방법·결과·고찰·결론·참고문헌·초록 등으로.
- `source_corrected: true`인 문장은 검수로 고친 원문이다. 그 원문을 번역한다.
- `ocr_uncertain: true`이거나 문장이 깨져 있으면 있는 그대로만 번역하고 추측하지 않는다. `uncertain: true`와 한국어 `note`(무엇이 불확실한지)를 단다. 문맥상 애매한 문장도 같다.
- 문맥: `preceding_context`와 같은 절의 앞뒤 문장을 보고 대명사·생략을 자연스럽게 잇되, 다른 문장의 내용을 이 문장으로 옮기지 않는다.

## 요약 규칙

`section` 출력의 문장만 근거로 쓴다(전체 요약은 논문 전체 문장). 바깥 지식, 추정한 조건·물성치를 넣지 않는다.

```json
{
  "items": [
    {"category": "purpose|method|condition|result|limitation",
     "text": "한국어 1~2문장", "kind": "author_claim|interpretation",
     "evidence": ["s14", "s15"],
     "numbers": [{"value": "18", "unit": "%", "condition": "φ = 0.25, 10^4 사이클 후", "sid": "s40"}],
     "calculations": []}
  ],
  "missing": ["limitation"],
  "keyPoints": [{"text": "…", "evidence": ["s5"]}],
  "keyNumbers": [{"label": "열전도도 감소율(최대)", "value": "18", "unit": "%", "condition": "10^4 사이클 후, φ = 0.25", "sid": "s6"}]
}
```

- 카테고리는 그 절에 **실제로 있는 것만** 쓴다(목적·방법·조건·결과·한계). 없는 것은 `missing`에 넣는다. 앱이 "원문에 명시되지 않음"으로 표시한다.
- 모든 항목에 근거 문장 id 1~4개를 단다. 근거 없는 항목은 쓰지 않는다.
- `kind`: 저자가 쓴 내용을 옮기면 `author_claim`. 여러 문장을 엮어 원문에 직접 없는 판단을 하면 `interpretation`으로 하고 "~로 볼 수 있다"처럼 조심스럽게 쓴다.
- 수치는 원문 표기 그대로 `value`에 쓰고 단위와 적용 조건·구간을 단다. 조건이 원문에 없으면 `"원문에 명시되지 않음"`. 앱이 값이 근거 문장에 실제로 있는지 확인한다.
- 계산은 꼭 필요할 때만 `calculations: [{"formula":"(0.82-0.74)/0.82×100","inputs":[{"value":"0.82","sid":"s45"},{"value":"0.74","sid":"s45"}],"result":"≈9.8 %"}]`. 앱이 "앱 계산"으로 표시한다.
- `keyPoints`·`keyNumbers`는 `__overall__`에만 쓴다(절 요약에는 생략 가능). 핵심은 논문이 실제로 주장하는 것 위주로 3~5개.

## 주의

- 긴 논문은 Claude Code 사용량을 많이 쓴다. 시작할 때 문장 수(`info`의 `sentences_to_translate`)를 알려 주고, 사용자가 원하면 일부 절만 처리한다.
- 같은 문장을 다시 `save`하면 새 버전이 되고, 앱이 기존 하이라이트를 새 번역에 다시 연결한다. 연결이 불확실하면 앱이 "대응 확인 필요"로 표시한다.
- 서버가 꺼져 있어도 CLI는 동작한다(데이터베이스 직접 사용). 화면을 보려면 서버(`start.cmd`)를 켠다.
