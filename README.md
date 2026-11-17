# Paper Reading Service — 논문 대조 읽기 (Paper Reader)

## 소개

논문 PDF를 올리면 원문 PDF와 한국어 번역을 나란히(PC·태블릿 가로: 좌우 / 폰·태블릿 세로: 상하) 읽고,
양쪽에 연동되는 하이라이트·밑줄·메모, 목차(outline) 기반 절별 요약을 제공하는 반응형 웹앱입니다.

- **문장 단위 대조**: 원문과 번역이 문장 기준으로 함께 스크롤되고, 하이라이트·밑줄·메모가 양쪽에 연동됩니다.
- **세 가지 번역 경로**: API 없이 로컬 모델(NLLB-200) / Claude API / Claude Code 스킬 `/paper-translate`(최고 품질).
- **구조 복원**: 2단 편집, 머리말·꼬리말, 수식·표·캡션·참고문헌을 구분해 읽기 순서대로 재구성하고, 스캔 PDF는 OCR합니다.
- **근거 있는 요약**: 절별로 목적·방법·조건·결과·한계를 정리하고 각 항목에 원문 근거 문장을 연결합니다.
- **여러 기기 이어 읽기**: 계정·주석·읽기 위치를 서버(SQLite)에 저장합니다.
- **Artifact 버전**: 서버 없이 claude.ai 안에서 같은 기능을 쓰는 단일 페이지 버전(`artifact/`).

## 작동 방식

```mermaid
flowchart LR
  P[PDF 업로드] --> X[추출 server/pdf/extract.ts<br/>pdf.js 텍스트·좌표 · 북마크 · OCR]
  X --> L[구조 분석 server/pdf/layout.ts<br/>단·읽기 순서 · 블록 분류 · 문장 분할 · outline]
  L --> DB[(SQLite<br/>문장·좌표·번역·주석)]
  DB --> Q[작업 큐 server/jobs.ts<br/>읽는 위치 우선]
  Q --> E{번역 엔진}
  E -->|키 없음| N[로컬 NLLB-200 + 추출 요약]
  E -->|ANTHROPIC_API_KEY| C[Claude API]
  K[Claude Code /paper-translate] -->|server/cli.ts| DB
  N & C --> V[수치·인용 번호 보존 검사] --> DB
  DB --> UI[React 뷰어<br/>원문 PDF ↔ 번역 동기 스크롤 · 하이라이트]
```

1. **추출**: pdf.js로 글자와 좌표를 뽑고, 글자가 없는 스캔 페이지는 tesseract.js로 OCR합니다.
2. **구조 분석**: 줄·단을 감지해 읽기 순서를 정하고 블록을 제목/초록/절/본문/수식/표/캡션/참고문헌으로 분류한 뒤 문장으로 나눕니다. 문장마다 PDF 좌표를 보관하므로 번역과 원문 위치를 서로 연결할 수 있습니다.
3. **번역·요약**: 지금 읽는 위치부터 우선 처리합니다. 저장할 때 원문의 수치·인용 번호가 번역에 그대로 남았는지 검사합니다.
4. **재번역**: 번역을 다시 저장해도 기존 하이라이트는 새 번역 문장에 다시 연결됩니다. Claude Code 번역은 백그라운드 엔진이 덮어쓰지 않습니다.

## 실행 방법

요구 사항: Node.js 24 이상 (내장 `node:sqlite` 사용).

```bash
npm install
cp .env.example .env      # 선택: API 키가 없으면 로컬 번역 엔진으로 동작
npm run build             # 클라이언트 빌드 → dist/
npm start                 # http://localhost:3000 (같은 네트워크의 폰·태블릿은 http://<PC IP>:3000)
```

개발 중에는 `npm run dev:server`(포트 3000)와 `npm run dev:client`(Vite, 포트 5173, /api 프록시)를 함께 실행합니다.

첫 화면에서 이메일·비밀번호로 계정을 만든 뒤, 다른 기기에서 같은 계정으로 로그인하면 이어 읽을 수 있습니다.

## Claude 안에서 바로 쓰기: Artifact 버전 (서버 불필요)

https://claude.ai/artifact/HC4cC19XD8idqwxLTzDBKK — Claude에 로그인한 상태로 열면 PDF 업로드부터 번역·요약·하이라이트까지 페이지 안에서 처리합니다.
번역·요약은 내 Claude 계정 사용량을 쓰며(첫 요청 때 허용 확인), 데이터는 페이지의 내 계정 전용 저장 공간에 저장되어 다른 기기에서도 이어집니다.

다시 빌드: `npx vite build --config artifact/vite.config.ts && node artifact/build-page.mjs` → `dist-artifact/page.html`(+ `app.js`, `pdf.worker.min.mjs`)을 Artifact로 게시.
로컬 점검(테스트 전용 가짜 런타임): `node artifact/test/serve.mjs` 후 `node artifact/test/check.mjs`.

## 고품질 번역: Claude Code 스킬 `/paper-translate` (추천)

API 키 없이 **Claude Code가 직접** 구조 검수·번역·요약을 하고 결과를 앱에 저장합니다. 앱 화면은 자동으로 갱신됩니다.

1. 앱에 PDF를 올립니다(`start.cmd`로 서버 실행 → http://localhost:3000).
2. Claude Code에서 `/paper-translate`(또는 "paper-reader 논문 번역해줘")를 실행합니다.
3. 스킬이 하는 일
   - **예약**: 백그라운드 엔진을 그 논문에서 멈춥니다(`claim`).
   - **구조 검수**: 수식·표·OCR 의심 부분을 PDF 이미지로 직접 보고 고칩니다. 수식은 LaTeX(화면에서 KaTeX로 표시), 표는 표로 재구성합니다.
   - **용어집 → 번역**: 읽는 위치부터 번역하며, 저장할 때 수치·인용 번호 보존을 자동으로 검사합니다.
   - **요약**: 절별 요약(목적·방법·조건·결과·한계와 근거 문장)과 전체 요약(핵심 내용, 주요 수치 표)을 만듭니다. 근거 id와 수치는 저장할 때 원문과 대조됩니다.

스킬 파일: 이 저장소의 `skill/paper-translate/SKILL.md`를 `~/.claude/skills/paper-translate/`에 복사해 사용합니다(파일 안의 앱 폴더 경로 `D:/PRes/paper-reader`는 설치 위치에 맞게 바꾸세요). 스킬은 이 폴더의 CLI(`npx tsx server/cli.ts`, 서버 없이도 데이터베이스에 직접 접근)를 사용합니다.
Claude Code 번역은 백그라운드 엔진이 덮어쓰지 않습니다. 번역을 다시 저장해도 기존 하이라이트는 새 번역에 다시 연결됩니다.

## 번역 엔진 (API 없이 사용 가능)

| 엔진 | 조건 | 번역 | 요약 | 외부 전송 |
|---|---|---|---|---|
| **로컬(기본)** | API 키 없음 | Meta NLLB-200(600M, int8)을 서버 CPU에서 실행. 문장당 약 4~6초(이 개발 PC 기준) | 저자 문장을 규칙으로 골라 목적·방법·조건·결과·한계로 분류하는 추출 요약 | 없음 (최초 1회 모델 약 850MB를 Hugging Face에서 내려받음) |
| Claude API | `ANTHROPIC_API_KEY` 설정 | 문맥·용어집 기반 학술 번역 | 근거 연결된 생성 요약 | 추출 텍스트만 전송 |

로컬 엔진의 한계: 전문용어 번역이 부정확할 수 있고(예: strain amplitude → “세트 진폭”), 용어집·원어 병기가 없으며,
부분 구절 대응은 역번역 기반 근사치라 항상 “근사” 또는 “문장으로 확장됨”으로 표시합니다.
모델 폴더는 `MODEL_DIR`(기본 `~/.paper-reader/models`)이며 Windows 경로 길이 제한 때문에 짧은 경로를 씁니다.

## 외부 서비스 설정 (선택)

| 서비스 | 용도 | 설정 |
|---|---|---|
| Anthropic Claude API | 번역, 용어집, 절별·전체 요약, 부분 구절 대응 | `.env`의 `ANTHROPIC_API_KEY` (서버에서만 사용, 브라우저에 노출되지 않음). 기본 모델 `claude-opus-5-5`, `ANTHROPIC_MODEL`로 변경 가능 |
| tesseract.js (로컬) | 스캔 PDF OCR | 서버 안에서 실행. 최초 1회 언어 데이터(`OCR_LANGS`, 기본 `eng`)를 공개 CDN에서 받음 |
| Google Fonts | 화면 글꼴 | 설정 불필요 (문서 내용 전송 없음) |

API 키 발급(선택): https://console.anthropic.com → API Keys. 키가 없으면 위의 로컬 엔진으로 번역·요약합니다.
`LLM_MODE=anthropic`으로 강제했는데 키가 없으면 번역·요약은 “서비스 미설정”으로 표시되고 **가짜 결과를 만들지 않습니다.**

### 다른 기기에서 접속(기기 간 동기화)
저장소와 인증은 이 서버(SQLite + 세션 쿠키)입니다. 폰·태블릿이 이 서버에 접속할 수 있어야 합니다.
- 같은 Wi‑Fi: `http://<PC의 IP>:3000` (Windows 방화벽에서 포트 허용 필요할 수 있음)
- 외부망: HTTPS 리버스 프록시(예: Caddy, Cloudflare Tunnel, Tailscale) 뒤에 두고 `COOKIE_SECURE=1`
- 본인만 쓸 경우 계정 생성 후 `ALLOW_REGISTRATION=0`

## 데이터 처리
- 원본 PDF: `data/originals/<id>.pdf` (읽기 전용으로 저장, 수정하지 않음)
- 파생 데이터: `data/paper-reader.sqlite` (추출 텍스트·좌표, 번역, 용어집, 요약, 주석, 읽기 위치)
- Claude API로는 **추출된 텍스트만** 전송(문장·제목·용어집). PDF 파일·이미지·계정 정보는 전송하지 않음
- 목록의 “삭제”는 원본과 모든 파생 데이터를 함께 지움. 앱 안 “데이터 처리 안내”에서도 확인 가능

## 구조
- `server/pdf/extract.ts` — pdf.js 텍스트·좌표 추출, 북마크·페이지 라벨, 스캔 페이지 OCR
- `server/pdf/layout.ts` — 줄·단 감지, 머리말/꼬리말 제거, 읽기 순서, 블록 분류(제목/초록/절/본문/수식/표/캡션/참고문헌), 문장 분할, outline
- `server/jobs.ts` — 처리 파이프라인, 번역·요약 작업 큐(읽는 위치 우선), 수치 보존 검사, 재번역 시 하이라이트 재연결
- `server/llm.ts` — Claude 호출(구조화 JSON 출력)
- `client/src/reader/*` — 가상화 PDF 뷰어, 번역 패널, 문장 기준 스크롤 동기화, 하이라이트, 패널

## 테스트
```bash
node tests/fixtures/make-fixtures.mjs      # 합성 테스트 PDF 생성 (Chrome 필요)
npx tsx tests/parse-test.ts tests/fixtures/out/paper-2col-bookmarks.pdf
# 모의 모드 서버(LLM_MODE=mock, 별도 DATA_DIR)를 띄운 뒤:
node tests/e2e.mjs http://localhost:3901
```
모의 모드의 번역·요약은 “〔모의 번역·테스트용〕” 표시가 붙은 가짜 출력이며 화면 상단에 경고가 표시됩니다.

## 저장소에 포함하지 않은 것
`node_modules/`, 빌드 결과(`dist/`, `dist-artifact/`), 사용자 데이터(`data/`), `.env`, OCR 언어 데이터(`eng.traineddata`, 최초 실행 때 자동 다운로드), 테스트 생성물(`tests/fixtures/out/`, `tests/screens/`).
