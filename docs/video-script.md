# 3분 영상 대본과 콘티 (9주차 초안)

작성 2026-12-21. Kaggle 제출용 YouTube 영상이다(3분 이하, 화려한 편집은 가산점 없음).
심사위원은 **영상으로 1차 선별**을 하고, 기준은 "작동하는 시스템을 얼마나 분명히 보여 주나"다(대회 Evaluation 페이지).
그래서 3분 중 약 2분을 실제 화면 녹화에 쓰고, 설명용 슬라이드는 짧게 둔다.

## 원칙
- **화면은 실제 작동 화면.** 미리 만든 그림으로 기능을 흉내 내지 않는다. 숫자는 화면에 실제로 나온 값을 쓴다.
- **동물 사진은 대회 데이터를 쓰지 않는다**(재배포 금지). 2026-12-22 팀 결정으로 Pexels 무료 라이선스 사진 6장을 쓴다. 출처, 라이선스, 장면 배치는 docs/video-photos.md에 있다.
- **결제는 "test mode / simulated"라고 화면에 적는다.** 진짜 돈이 오가는 것처럼 보이게 하지 않는다.
- 내레이션은 영어 약 360단어다. 분당 150단어로 읽으면 2분 25초이고, 화면 전환 여유를 더해 3분 안에 들어간다. 자막을 함께 단다.
- 동물 이름은 가상 이름(Bella, Max)을 쓴다.

## 콘티

| # | 시간 | 화면 | 화면 위 글자 | 내레이션 (영어) |
|---|---|---|---|---|
| 1 | 0:00–0:12 | 휴대폰 화면의 구조자 SNS 게시물(직접 만든 예시). 사진이 어둡고 글이 없다 | "Which pet first? What should the post say?" | Rescuers in Malaysia raise money one pet at a time, on social media, with no data and very little time. Which pet needs a campaign first, and what should the post look like? |
| 2 | 0:12–0:24 | 한 장짜리 흐름도: Coach → Share card → Campaign page → Learn | "Runs in your browser · $0 per 1,000 users" | PawPitch is a free campaign coach. It scores a pet's long-stay risk, improves the listing, makes a share card with a donation link, and learns which cards bring real people back. Every model runs in the browser. |
| 3 | 0:24–0:36 | 공개 데모 첫 화면 → 첫 방문 안내(모델 다운로드 묻기) → "Download now" | "One-time 93 MB download · photos stay on your device" | On first visit it asks before downloading the photo model once. After that it opens instantly, and photos never leave the phone. |
| 4 | 0:36–1:02 | 사진 4장 넣기 → 양식 입력(고양이, 2살, 입양비 RM 150) → "Get suggestions" → 위험 구간과 제안 목록 | 위험 % 원 표시, "Estimated" / "May help" 꼬리표에 강조 원 | Add photos and a few details, and press Get suggestions. This cat needs extra help: listings like this often wait more than 100 days. The coach suggests using photo 3 as the cover and waiving the fee, funded by a campaign, each with a range. Photo count and video only say "may help", because the evidence there is weak. |
| 5 | 1:02–1:10 | "Make photo 3 the cover" 누름 → 위험 %가 낮아짐 | "Within-rescuer estimate, not a promise" | One click applies the suggestion. The numbers are associations checked within the same rescuer, not promises. |
| 6 | 1:10–1:32 | 공유 카드: 문구가 자동으로 채워짐 → 버튼 3개(Introduce / Ask for help / Ask to share) 차례로 누름 → 한 줄 직접 고침 → 레이아웃 A/B 전환 | "Templates + your facts · no AI writing" | The share card fills its message from fixed templates and only the facts you entered. It never invents details or uses guilt. Switch the style, or write your own words; they are always kept. |
| 7 | 1:32–1:58 | "Create campaign page" → 링크 생성 → 휴대폰 화면 크기로 캠페인 페이지 열기 → RM 25 선택 → 테스트 결제 화면 → 돌아와서 모금액 RM 25 | "Simulated payment — no real money" | Publishing creates a campaign page with a tracked link for each card variant. A supporter opens it and gives 25 ringgit. In this demo the payment step is simulated; in production it is Stripe Checkout. The total updates. The page closes after 90 days and its photos are deleted. |
| 8 | 1:58–2:16 | 같은 링크를 미리보기 봇(curl, WhatsApp 미리보기 이름표)으로 열기 → 열람 수가 그대로임. 이어서 밴딧 사후분포 표(/arms) | "Bots don't count · bandit learns from humans" | Link-preview bots open almost every shared link, so they are filtered out. Only people who actually see the page count. A bandit uses those human opens to pick the card layout and photo that work best for each risk level. |
| 9 | 2:16–2:40 | Kaggle Notebook 표 3개: ① 그룹 교차검증 AUC 0.783 vs 로지스틱 0.668 ② 보정표 ③ 이름·소개글 방향 반전 표 | "Group CV by rescuer · calibrated · honest effects" | Behind it: a long-stay model validated by rescuer, AUC 0.78 against 0.67 for a simple baseline, and well calibrated. We dropped suggestions that look good but reverse within the same rescuer, like adding a name. |
| 10 | 2:40–2:55 | 비용 표와 모금 시나리오 표(Writeup과 같은 숫자) | "$0 hosting for 1,000 users · ~11,500 pages/month free" | Hosting for a thousand active users costs nothing on the free plan, and inference is free because it runs on the user's device. Even at a hundred thousand campaigns a month, the bill is about 34 dollars. |
| 11 | 2:55–3:00 | 로고와 데모 주소 | 데모 주소, "Made for PetFinder.my rescuers" | PawPitch: help the pets who wait longest, first. |

길이 합계는 2:55~3:00이다. 녹화한 뒤 3:00을 넘으면 4번과 9번을 줄인다.

## 준비물과 녹화 방법
| 준비물 | 상태 | 메모 |
|---|---|---|
| 동물 사진 4~6장(대회 데이터 아님) | **준비됨(12-22)** | Pexels 6장(`video/photos/`). 앱이 Bella 사진 3을 대표 사진으로 제안하는 것을 확인했다. 녹화 전 확인 사항은 docs/video-photos.md 3절에 있다(대표 사진 적용 시 위험 % 변화 폭, 성별, 소개글) |
| 공개 데모에서 3~6번 장면 | 가능 | 12-21부터 https://pawpitch-fund.bluelikeness.workers.dev 에 최신 판이 배포돼 있다 |
| 7~8번 장면(캠페인 페이지·결제·봇) | 가능 | 12-21 배포됨. 결제는 시험 결제 화면("TEST PAYMENT SCREEN")이다. 7번 화면 글자와 내레이션은 12-22에 이에 맞게 고쳤다 |
| 9번 Notebook 표 | 가능 | Kaggle 비공개 Notebook 실행 결과 화면 |
| 녹화 | 가능(무료) | Playwright 화면 녹화(`record_video`)로 자동 녹화하거나 팀이 직접 녹화. 마우스 움직임은 직접 녹화가 자연스럽다 |
| 내레이션 | 선택 | 팀 목소리 녹음, 또는 무료 TTS(edge-tts). 유료 음성 서비스는 쓰지 않는다 |
| 자막 | 가능 | 위 내레이션 그대로 |
| YouTube 업로드 | 팀 계정 | "일부 공개(Unlisted)"로 올려도 링크로 볼 수 있다 |

## 화면 위 숫자 확인 목록 (녹화 후)
- 위험 %와 제안 숫자는 녹화 화면의 값을 그대로 자막에 쓴다. 대본의 "photo 3", "RM 150"은 예시이며 실제 화면에 맞춰 바꾼다.
- 9~10번 숫자는 Writeup(`docs/writeup-draft.md`)과 같아야 한다.
