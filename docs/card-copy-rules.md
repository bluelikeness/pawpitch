# 공유 카드 문구 규칙 (9주차, LLM 없음)

작성 2026-12-21. **팀 결정(2026-12-21): 카드 문구는 LLM 없이 템플릿과 규칙으로 만든다.**
코드: `web/card-copy.mjs`. 시험: `web/test/card_copy.mjs`, `web/test/card_copy_browser.py`.
코치 패널 문구 원칙(`docs/coach-copy-principles.md`)과 같은 정신을 따른다. 약속하지 않고, 사실만 쓰고, 동물을 탓하지 않는다.

## 1. 어떻게 동작하나
- 구조자가 코치 화면에 입력한 값으로 문구 3종을 만든다. 입력값은 종, 나이, 성별, 마릿수, 이름, 접종·구충·중성화, 건강, 입양비, 지역이다.
- 기본 문구는 **모델의 위험 구간**으로 고른다. 구조자는 버튼으로 다른 문구를 고르거나 직접 고칠 수 있다.
- 구조자가 직접 고친 글은 **다시 계산해도 덮어쓰지 않는다**. 버튼을 다시 누를 때만 제안 문구로 돌아간다.
- 같은 입력이면 항상 같은 글이 나온다. 외부 호출이 없고 비용이 0이며, 사진과 글이 기기 밖으로 나가지 않는다.

| 문구 종류 | 버튼 | 언제 기본값인가 | 예 (가상 동물) |
|---|---|---|---|
| intro | Introduce | 위험 낮음·중간 | Meet Bella, a little kitten in Selangor. She is vaccinated and dewormed and ready for a loving home. |
| help | Ask for help | 위험 높음 + 후원 페이지 있음 | Max can go home fee-free. Your gift covers his vet care until he finds a loving home. |
| share | Ask to share | 위험 높음 + 후원 페이지 없음 | Can't adopt right now? Sharing this card helps them reach the right family. |

- help는 후원 페이지가 없으면 돈 이야기를 빼고 "공유"를 부탁한다. 예: "…could use a little help finding a loving home. One share can reach the right family."
- 문구 종류별로 어느 쪽이 후원을 더 모으는지는 **아직 모른다**. 이벤트의 `copy` 필드에 문구 종류만 남긴다(글 내용은 남기지 않는다). 나중에 수집을 켜면 비교할 수 있다. 지금 밴딧이 고르는 축은 레이아웃×표지 사진 그대로이고, 문구는 밴딧 축에 넣지 않았다. 변형이 4개에서 12개로 늘면 학습이 느려지기 때문이다.

## 2. 규칙
1. **입력한 사실만 쓴다.**
   - "vaccinated", "dewormed", "neutered/spayed"는 해당 칸이 Yes일 때만 쓴다. spayed는 암컷 1마리일 때만 쓴다.
   - "fee-free"는 입양비가 0일 때만 쓴다.
   - 돌봄 비용 표현은 help 문구에서만 쓴다. 기본은 "food and vet care"이고, 건강 칸이 경상·중상이면 "vet care"로 쓴다.
2. **돈은 후원 페이지가 있을 때만 부탁한다.** 없으면 공유나 입양을 부탁한다.
3. **죄책감·거짓 긴급함·약속 금지.** 금지어 목록(`BANNED`): guarantee, last chance, urgent, desperate, die/dying/death, kill, euthan-, put down, put to sleep, only you, before it's too late, hurry, cruel, abandon, dumped. 시험에서 템플릿 부분에 금지어가 0건인지 확인한다.
4. **위험 점수를 문구에 드러내지 않는다.** "기다릴 가능성이 높다" 같은 말은 쓰지 않는다. 위험 구간은 문구 종류를 고르는 데만 쓴다.
5. **문법을 맞춘다.**
   - 성별에 따라 he/she/they를 쓰고, 여러 마리면 they와 복수 동사를 쓴다.
   - 3개월 이하는 little, 2세 미만은 young, 7세 이상은 senior, 그 사이는 gentle을 쓴다.
   - 1세 미만은 puppy/kitten, 그 이상은 dog/cat이다.
6. **이름 칸 정리.** 이름처럼 보이지 않으면 이름 대신 "this little kitten"을 쓴다.
   - 대회 데이터 1.5만 건을 보니 이름 칸에 "No Name Yet", "2 Cute Puppies", "Kitty For Adoption", "Shih Tzu" 같은 설명이나 메모가 많았다.
   - 거르는 경우: 숫자 포함, 4단어 이상, 18자 초과, 동물 종류·품종·입양 관련 단어 포함, 글자 2개 이상인 단어가 없음.
   - 이모지와 문장부호는 지운다. 그 결과 데이터에서 이름을 그대로 쓰는 비율은 67%였다.
7. **길이.** 최대 140자이고, 카드에서 3줄 안에 들어가야 한다. 레이아웃 B와 1:1 레이아웃 A의 여유가 3줄이다. 실제 Chrome에서 카드 글꼴로 재서 확인한다.

## 3. 시험 결과 (2026-12-21, 모두 이 PC에서)

| 시험 | 범위 | 결과 |
|---|---|---|
| 규칙 시험(`node web/test/card_copy.mjs`) | 가상 동물 조합 839,808개 × 문구 3종 = **2,519,424개** | 규칙 위반 **0**, 최대 128자 |
| 같은 시험, 대회 데이터 행 | 14,993행 × 후원 페이지 유무 2 × 문구 3종 = 89,958개 | 위반 **0**, 최대 126자, 이름 사용 가능 67% |
| 고정 예시 | 이름 정리 7건, 문장 3건, 기본 문구 선택 2건 | 12/12 |
| 카드 맞춤(`python -I web/test/card_copy_browser.py`, 실제 Chrome) | 82,944개 문구를 카드 글꼴로 측정 | 3줄 초과 **0**, 가장 긴 문구도 3줄 |
| 전체 화면(`web/test/site_check.py`) | 코치 실행 → 문구 자동 채움 → 버튼 3개 → 직접 입력 → 코치 다시 실행 | 자동 채움, 종류별로 다른 글, **직접 쓴 글 유지**, 이벤트 `copy` 4종 기록 |
| 서버 API(`workers/fund/test/e2e.mjs`) | `copy`에 문구 종류는 저장, 글 내용은 거부 | 87/87 |

- 규칙 시험은 결과 파일(`outputs/card_copy_check.json`)에 집계만 남긴다. 대회 데이터의 이름은 `<n chars>`로 가리고, 글에 든 이름은 `<name>`으로 바꾼다.
- 대회 데이터 행은 `src/export_copy_rows.py`로 이 PC의 임시 폴더에만 뽑는다. 위험 구간은 장기 체류 모델의 교차검증 예측값으로 정한다. 데이터 행 기준 기본 문구는 후원 페이지가 있을 때 intro 10,703건, help 4,290건이다.

## 4. 이벤트 필드 `copy`
| 값 | 뜻 |
|---|---|
| `tpl_intro`, `tpl_help`, `tpl_share` | 제안 문구를 그대로 씀 |
| `tpl_edited` | 제안 문구를 구조자가 고침 |
| `own` | 빈칸이거나 처음부터 직접 씀 |
| `slot_v0` | 5~8주차 이름(구조자가 직접 쓴 글). 옛 이벤트 호환용 |

## 5. 하지 않은 것
- LLM이나 유료 API는 쓰지 않는다(팀 결정).
- 말레이어(Bahasa Malaysia) 문구는 만들지 않았다. 원어민 검토 없이 번역문을 내보내지 않는다.
- 소개글(Description)의 내용은 읽어서 쓰지 않는다. 자유 글이라 사실 확인이 안 되기 때문이다.
