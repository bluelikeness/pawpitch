# 코치 화면 문구 원칙 (3주차)

대상: 보호소·구조자가 보는 "무엇을 바꾸면 좋을까" 코치 패널의 **고정 문구(템플릿)**.
SNS 카드 문구와는 별개이며, 이 문서는 카드 문구를 다루지 않는다.
카드 문구는 9주차에 LLM 없이 템플릿과 규칙으로 만들기로 정했다(팀 결정 2026-12-21). 규칙은 `docs/card-copy-rules.md`에 있다.
제품 화면은 영어(말레이시아 이용자·심사위원 기준)로 쓰고, 아래 예시도 영어로 둔다.

## 왜 원칙이 필요한가
- 모델이 계산하는 효과는 "이런 프로필이 대체로 어떤 결과를 보였나"의 **연관**이다. 인과 효과가 아니다.
- 2주차 점검에서 모델 효과는 방향은 맞지만 크기가 같은 보호소 안 비교(고정효과)보다 1.4~6배 컸다.
- 그래서 화면 숫자는 **같은 보호소 안 비교(고정효과) 추정값**만 쓴다.
  - 4주차부터는 그 동물의 수정 크기(예: 대표 사진 매력도 차이)에 맞춘 추정값과 90% 구간을 표시한다.
  - 3주차 방식(k × 모델 효과)은 동물 한 마리에 20%p가 넘는 효과를 보이는 경우가 있어 바꿨다.
  - 어떤 제안이 해당되는지와 전체 위험은 ML 모델이 정한다.
  - 자세한 내용: `docs/week3-report.md`, `docs/week4-report.md`.

## 원칙
1. **연관으로 말하고, 약속하지 않는다.**
   - 쓰기: "Listings like this tend to find homes faster with…"
   - 금지: "This will get Milo adopted", "guaranteed", "X% more donations".
2. **숫자는 보정값 + 범위로, 반올림해서.**
   - 1%p 단위로 반올림한다. 범위(90% 구간)를 함께 보여 준다: "about 3 pts lower risk (1–5)".
   - 보정 신뢰구간이 0을 포함하는 제안(`uncertain: true`)은 **숫자 없이** "May help" 꼬리표로 맨 뒤에 둔다.
   - 보정 후 1%p 미만이면 숫자 대신 "Small effect"로 쓴다.
3. **위험 점수는 동물 탓이 아니라 "도움이 필요한 정도"로 쓴다.**
   - 쓰기: "Needs extra help — similar listings often wait 100+ days".
   - 금지: "Low-value pet", "unlikely to be adopted", 빨간 경고색으로 동물 사진을 덮는 표시.
4. **바꿀 수 있는 것만 제안한다.** 나이·품종·중성화·보호소 규모는 절대 제안하지 않는다(엔진에서 이미 제외).
   이름 붙이기·소개글 늘리기도 같은 보호소 안에서 방향이 뒤집혀 제안하지 않는다.
5. **입양비 0 제안에는 조건을 붙인다.** "Waive the fee and cover it with a campaign" — 비용 보전 방법(모금)과 함께만 제안한다.
   단독으로 "입양비를 없애라"고 쓰지 않는다.
6. **사진 제안은 구체적으로.** "Use photo 3 as the cover"처럼 어느 사진인지 썸네일로 보여 준다. 매력도 점수(0–100)는 보조 정보로만.
7. **한 번에 최대 3개.** 보정 효과 큰 순. "모두 적용 시" 합계는 확실한 제안만 더한 값으로, "up to about N pts" 표현.
8. **출처를 한 줄로 밝힌다.** "Estimated from 15k past PetFinder.my listings; compares listings within the same rescuer."

## 템플릿 (영어, 엔진 출력 키 기준)
| key | 제목 | 본문 |
|---|---|---|
| cover | Use photo {to} as the cover | Covers like this one tend to get more attention. About {d} pts lower long-stay risk ({lo}–{hi}). |
| photos | Add {to - from} more photos ({to} total) | May help — more photos give adopters and donors more to share. (숫자 없음: 보정 결과 불확실) |
| fee | Waive the {from} RM fee, fund it with a campaign | Fee-free listings tend to find homes faster. About {d} pts ({lo}–{hi}). |
| video | Add a short video | May help — the evidence is weaker for video. (숫자 없음: 보정 결과 불확실) |
| (합계) | If you do all of these | Long-stay risk could drop from {risk}% to about {combined}%. |

3주차 보정 기준으로 숫자를 보여 주는 제안은 cover, fee 두 가지뿐이다(photos, video는 `uncertain: true`).
`{d}`, `{lo}`, `{hi}`는 엔진의 `delta_pp`, `range_pp`를 1%p 단위로 반올림한 값. 위험 점수는 % 정수로.

## 제안을 따른 뒤의 위험 % (2026-12-22, docs/risk-display-fix.md)
- 구조자가 숫자가 있는 제안(대표 사진, 입양비 0)을 따르면, 위험 %는 **그 제안의 추정치만큼만** 바뀐다:
  `처음 대표 사진·입양비로 계산한 위험 − 따른 제안들의 추정치`.
- 다른 입력(나이, 소개글, 사진 수 등)을 바꾸면 그 부분은 모델 계산대로 바뀐다.
- 밴드 아래에 한 줄로 밝힌다: "Was {start}% before your changes ({what}). Now about {now}% (range {lo}–{hi}%), using the same estimate as the suggestion."
- 이유: 모델 그대로 다시 계산하면 대표 사진 하나에 최대 30점 가까이 움직였다(같은 보호소 안 비교 추정은 1~3점). 제안이 말한 숫자와 화면 숫자가 어긋나지 않게 한다.

## 하지 않을 것
- 다른 동물과의 순위 비교 노출("Bottom 10% of pets").
- 모금액·입양 성사 예측치 노출(라벨이 없으므로 근거 없음).
- 보정 전 모델 값(`raw_delta_pp`) 노출 — 내부 디버깅용으로만 쓴다.
