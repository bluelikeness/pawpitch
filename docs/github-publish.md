# 공개 GitHub 준비 (2026-12-22)

**팀 결정(2026-12-22):**
- 계정은 `bluelikeness`, 저장소는 `pawpitch`이다.
- 라이선스는 코드 MIT, 문서 CC BY 4.0이다.
- 공개 전에 대회 데이터, 비밀값, 이메일을 빼고 누출 검사를 한다.

**상태:** 올리기 직전까지 준비를 마쳤다. 공개 사본을 만들었고, 누출 검사를 통과했고, 로컬 커밋 1개를 만들었다.
아직 GitHub에는 아무것도 올리지 않았다. 이 PC의 `gh` 로그인 토큰이 만료돼서 팀이 다시 로그인해야 한다(4절).

## 1. 구조

- **공개 사본 위치:** `C:\work\alba\pawpitch-public`. 작업 폴더와 따로 둔다.
  - 작업 폴더(`C:\work\alba\petfinder`)에는 대회 데이터(`data/`), 모델 가중치(`models/`), 실행 결과(`outputs/`), 비밀값이 함께 있다.
  - 그래서 작업 폴더 자체는 git 저장소로 만들지 않는다. 실수로 올릴 위험을 없애기 위해서다.
- **만드는 스크립트:** `python -I src/export_public_repo.py` (작업 폴더에서)
  - 허용 목록에 있는 파일만 공개 사본에 복사한다.
  - 복사본을 검사한다.
  - 문제가 1개라도 있으면 실패(exit 1)하고, 파일과 줄을 보고한다.
  - 결과는 `outputs/public_repo_audit.json`에 남는다.
  - 공개 사본에 `.git`이 있으면 기록은 두고 파일만 새로 고친다. 그래서 고친 뒤 다시 돌리고 새 커밋을 만들면 된다.
- **공개 사본에만 있는 파일:** 작업 폴더 `public_repo/`에 원본이 있다.
  - `README.md`(영문)
  - `LICENSE`(MIT, 저작권자 `bluelikeness`)
  - `LICENSE-docs`(CC BY 4.0)
  - `NOTICE.md`(제3자 구성요소와 데이터 설명)
  - `.gitignore`
  - `requirements.txt`(이 PC에서 쓴 버전)

## 2. 들어가는 것과 빠지는 것

| 들어감(94개 파일, 약 1.9MB) | 빠짐 |
|---|---|
| `src/*.py`(학습·보정·내보내기·빌드) | `data/`(대회 데이터 전부) |
| `web/`(코치 화면, 카드, 안내문·삭제 화면, 시험) | `models/`(학습 가중치, CLIP 원본 500MB) |
| `web/model/pawpitch-model.json`(이미 공개 사이트에서 제공 중, 집계 파라미터만) | `outputs/`(실행 결과, 캡처, 행 단위 결과) |
| `workers/fund/`, `workers/events/`(코드, 스키마, 시험) | `site/`(빌드 결과) |
| `deploy/`(옛 주소 안내 Worker) | `.dev.vars`, `.secrets.prod.json`, `.wrangler/` |
| `notebooks/pawpitch_models.ipynb`(출력 없는 원본), `kaggle_kernel/` | 실행된 Notebook(`*.executed.ipynb`, 출력에 데이터가 찍힐 수 있음) |
| `docs/*.md` | `CLAUDE.md`(작업 방식, 세션 정보) |
| | `src/export_public_repo.py`(비밀 파일 위치와 검사 표지를 담고 있어서 로컬에만 둠) |
| | `deploy/wrangler.static-week5.jsonc.bak` |

**공개 사본에서 바꾼 것:** 원본 파일은 그대로 두고 사본에서만 바꿨다.
- **문서:** 내부 호칭 `팀`를 `팀`으로 바꿨다(조사도 맞춤).
- **코드 주석:** `팀`를 `team`으로 바꿨다.
- **문서 속 예시 동물 ID 1개:** `<PetID>`로 바꿨다.
- **브라우저 시험 2개(`web/test/browser_check.py`, `site_check.py`):** 예시 동물 ID를 코드에 쓰지 않고 환경변수 `PAWPITCH_EXAMPLE_PET`에서 읽는다.
- **`workers/fund/wrangler.jsonc`:** 실제 D1 ID를 `<your-d1-database-id>`로 바꿨다.
- **시험용 합성 사진:** 사진 대신 다시 만드는 스크립트 `web/test/make_test_images.py`를 넣었다. 지금 사진과 바이트 단위로 같은 것을 확인했다.

## 3. 누출 검사 결과 (2026-12-22, 통과)

| 검사 | 범위 | 결과 |
|---|---|---|
| 데이터 형식 파일(.csv .pkl .npz .onnx .zip 등) | 전체 | 0 |
| 대회 ID(PetID, RescuerID, Pawpularity Id) | 35,998개 ID와 대조 | 0 (바꾼 뒤) |
| 소개글 8단어 연속 일치 | 소개글 18,951개 | 1건 검토. 우리가 쓴 시험 문장 "…vaccinated and spayed and ready for a loving home"이 소개글 1개와 우연히 겹침. 흔한 영어 표현이라 둠 |
| 대회 사진과 같은 파일 | 공개 사본에 사진 파일 자체가 없음 | 0 |
| 비밀값 | 운영 비밀값, Kaggle 토큰, wrangler 로그인 토큰 7개 값과 대조 | 0 |
| 키 모양 문자열(sk_live, whsec_, ghp_, 개인 키 등) | 전체 | 0. 시험용 가짜 값(`sk_test_localfake…`, `whsec_localfake…`)만 있음. 일부러 코드에 넣은 버리는 값 |
| 이메일 | 전체 | 0. 봇 판별 시험의 공개 크롤러 연락처 2개는 허용(봇 User-Agent 문자열의 일부) |
| 개인 표지(PC 사용자명, 회사 도메인, 계정·세션 ID, D1 ID, 내부 호칭) | 전체 | 0 |
| 1MB 넘는 파일 | 전체 | 0. 모델 JSON 1.28MB는 예외로 허용(이미 공개 사이트가 제공) |
| 드문 반려동물 이름 | 대회에서 2번 이하 나온 6자 이상 이름 | 35개가 걸렸지만 모두 일반 단어(button, family, terrier 등). 개인 식별 이름 없음 |

`git grep`으로 한 번 더 확인했다. 개인 표지가 0건이었다.

- **커밋 작성자:** `bluelikeness <bluelikeness@users.noreply.github.com>`
  - GitHub가 제공하는 비공개용 주소다. 이 저장소에만 설정했다.
  - 이 PC의 전역 git 이메일은 쓰지 않았다.

## 4. 올리기 (팀 로그인 필요)

**1. 팀이 할 일 (한 번):** Claude Code 입력창에 아래를 입력하고, 브라우저에서 `bluelikeness` 계정으로 승인한다.

```
! gh auth login -h github.com -p https -w
```

**2. 그다음 제가 할 일:**

```
cd C:\work\alba\pawpitch-public
gh repo create bluelikeness/pawpitch --public --source . --remote origin --push \
  --description "PawPitch: campaign coach + share cards + fundraising pages for pet rescuers (Kaggle PetFinder.my AI Fur Good)"
```

**3. 올린 뒤 확인할 것:**
- GitHub가 라이선스를 MIT로 인식하는지
- README가 제대로 보이는지
- 공개 페이지에서 `data/`, `models/`, `outputs/`가 없는지
- Writeup의 `[GITHUB]` 칸 채우기

**비용:** $0. 공개 저장소는 무료다.

## 5. 고친 뒤 다시 올리는 법

1. 작업 폴더에서 `python -I src/export_public_repo.py`를 돌린다. 반드시 통과해야 한다.
2. `cd ../pawpitch-public && git add -A && git commit`
3. `git push`
