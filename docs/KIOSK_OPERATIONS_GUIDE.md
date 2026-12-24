# AGAIN Kiosk 최신 통합 운영 가이드

> 최종 확인일: 2026-09-03 · 운영 브랜치: `main`

이 문서는 AGAIN Kiosk의 현재 운영 구조, 새 PC 설치, 환경설정, 실행, 업데이트,
프린터와 결제 장비 설정, 테스트 및 장애 대응을 한곳에 모은 기준 문서입니다.
다른 문서의 Vercel 배포 또는 property4 Web Serial 설명이 이 문서와 충돌하면 이 문서를 따릅니다.

## 1. 시스템 개요

AGAIN Kiosk는 숙소별 키오스크에서 다음 기능을 제공합니다.

- 예약자 이름 또는 Toss Front QR로 예약 조회
- 현재 키오스크와 예약 숙소가 일치하는지 확인
- 체크인 처리 후 객실번호와 도어락 비밀번호 표시·인쇄
- 공실 조회 후 숙박 또는 대실 현장예약
- 현금 또는 카드 결제
- Google Sheets 예약 기록 및 Firebase 객실 상태·PMS 대기열 갱신
- 관리자 화면의 장비 진단, 매출 확인, 카드 승인취소
- 외부 요청을 Firebase 인쇄 대기열로 전달하는 원격 인쇄

현재 운영은 Vercel 자동 배포 방식이 아닙니다. 개발 PC에서 GitHub에 push하고,
각 키오스크 PC가 같은 브랜치를 `git pull --ff-only`로 내려받아 로컬에서 실행합니다.

## 2. 현재 구성

```text
키오스크 Electron
├─ 로컬 Next.js 화면·API (http://localhost:3000)
│  ├─ Google Sheets: 예약 조회·체크인·현장예약 기록
│  └─ Firebase: 객실 상태·PMS 상태·PMS/인쇄 대기열
├─ 로컬 Python Hardware Server (ws://localhost:8082)
│  ├─ property1, property3 A: Bixolon, ONEPLUS 개별 지폐 장비
│  └─ property4, property3 B: BAC-2400/3400 통합 지폐 보드
├─ Windows 인쇄 시스템
│  ├─ property4: SAM4S GCUBE 드라이버 인쇄
│  └─ property3 B: WOOSIM WSP-CP383 Windows 큐 (이미지 + 커팅 1회 RAW 작업)
└─ Toss Front Bridge
   └─ WebSocket 또는 Serial로 Toss Front 플러그인과 통신
```

Electron은 실행 후 Python Hardware Server를 자동으로 시작합니다. 정상 실행 중에는
`hardware_server/start_server.bat`를 별도로 실행하지 않습니다. 별도 실행하면 8082 포트나
COM 포트를 두 프로세스가 동시에 사용해 충돌할 수 있습니다.

## 3. Property별 운영 방식

| Property | 객실 구분 | 화면 모드 | 영수증 프린터 | 현금 장비 |
|---|---|---|---|---|
| `property1` | C동, D동 | 기존 PMS 위 Electron 오버레이 | Bixolon, Hardware Server | 개별 인식기·배출기 |
| `property2` | Kariv | 기존 PMS 위 Electron 오버레이 | 현재 키오스크 출력 흐름에서 사용 안 함 | 개별 인식기·배출기 |
| `property3` | A동 (`KIOSK_BUILDING=A`) | Electron 전체화면 | Bixolon, Hardware Server | ONEPLUS 개별 인식기·배출기 |
| `property3` | B동 (`KIOSK_BUILDING=B`) | Electron 전체화면, 현장 PC ia32 | WOOSIM WSP-CP383, Windows 큐 | MULTI3400 통합 보드, BV1/BD1 경로 (현장 규약 미검증) |
| `property4` | CAMP | Electron 전체화면 | SAM4S GCUBE, Windows 드라이버 | BAC-2400 통합 보드 |

소스에서 객실 구분은 `C/D → property1`, `KARIV → property2`, `A/B → property3`,
`CAMP → property4`로 판단합니다. 한 property 전용 변경은 반드시 property ID 조건으로
제한하여 다른 숙소의 흐름을 바꾸지 않아야 합니다.

## 4. 저장 위치와 Git 원칙

### Git에 커밋하는 항목

- `app/`, `components/`, `lib/`, `electron/`, `hardware_server/`의 공용 소스
- `package.json`, `package-lock.json`과 공용 설정
- 운영 배치 파일과 문서
- 모든 키오스크에 동일하게 적용해야 하는 수정

### PC에만 두는 항목

- `.env.local`: 비밀키, property ID, COM 포트, 프린터 이름과 출력 보정값
- `.next/`, `dist/`, 로그, 임시 폴더와 ZIP 산출물
- Toss 개발자센터에 직접 업로드할 로컬 플러그인 변경과 ZIP
- `C:\AGAIN_kiosk\sam4s`, `bixolon`, 제조사 드라이버·유틸리티·SDK 원본

`toss-front-plugin`의 기본 파일 일부는 과거부터 Git이 추적하고 있습니다. 현재 운영 원칙은
사용자가 Git 반영을 별도로 요청하지 않는 한 이 폴더의 로컬 변경과 ZIP을 스테이징하지 않는 것입니다.
키오스크 PC에서는 공용 소스를 직접 수정하지 않아야 하며, `git status --short`에 추적 파일 변경이
나타나면 pull하기 전에 원인을 확인합니다.

## 5. 새 키오스크 PC 설치

### 5.1 준비 프로그램

- Windows 10/11 64비트
- Git
- Node.js 22 LTS 권장 (`22.15.0` 환경에서 확인)
- Python 3와 `pip`
- 해당 PC의 USB/Serial 장치 드라이버
- property4: SAM4S GCUBE Windows 프린터 드라이버

PowerShell에서 `npm` 실행 정책 오류가 나면 항상 `npm.cmd`를 사용합니다.

### 5.2 저장소 받기

새 PC에서는 운영할 폴더에서 다음 브랜치를 clone합니다.

```powershell
git clone --branch main https://github.com/worldchamps/v0-kiosk2-hc.git
cd v0-kiosk2-hc
```

이미 clone되어 있다면 브랜치와 변경 상태부터 확인합니다.

```powershell
git branch --show-current
git status --short
```

브랜치는 `main`이어야 합니다. 키오스크 PC에서 수정 파일이 보이면
임의로 reset하거나 덮어쓰지 말고 먼저 변경 내용을 확인합니다.

### 5.3 의존성 설치와 최초 빌드

가장 간단한 최초 설치 방법은 저장소 루트에서 다음 파일을 실행하는 것입니다.

```powershell
.\build_all.bat
```

이 파일은 Python Hardware Server 패키지, Node 모듈, Next.js 운영 빌드를 순서대로 준비합니다.
직접 실행할 경우에는 다음과 같습니다.

```powershell
python -m pip install -r hardware_server\requirements.txt
npm.cmd install
npm.cmd run build
```

## 6. `.env.local` 설정

`.env.local`은 저장소 루트에 만들며 Git에 커밋하지 않습니다. 기존 정상 키오스크에서
복사할 때도 키오스크별 property, 위치, COM 포트와 프린터 이름은 새 PC 환경에 맞춰 확인합니다.

### 6.1 공통 property 설정

다음 세 property 값은 동일하게 맞춥니다.

```env
KIOSK_PROPERTY=property4
KIOSK_PROPERTY_ID=property4
NEXT_PUBLIC_KIOSK_PROPERTY_ID=property4
KIOSK_START_LOCATION=Camp
OVERLAY_MODE=false
KIOSK_WINDOW_MODE=true
```

property별 대표값:

| Property | ID 값 | `KIOSK_START_LOCATION` | `OVERLAY_MODE` |
|---|---|---|---|
| Property1 | `property1` | 필요 시 `C` 또는 `D` | `true` |
| Property2 | `property2` | `KARIV` | `true` |
| Property3 | `property3` | `A` 또는 `B` | `false` |
| Property4 | `property4` | `Camp` | `false` |

`KIOSK_WINDOW_MODE=true`는 운영 PC의 Electron 창을 키오스크 전체화면으로 고정합니다.
오버레이 키오스크에서는 기존 PMS 창 제목에 맞는 `PMS_WINDOW_TITLE`도 설정합니다.

### 6.2 Firebase와 Google Sheets

실제 값은 기존 보안 저장소에서 전달받아 입력합니다. 값 자체를 문서나 Git에 기록하지 않습니다.

```env
FIREBASE_PROJECT_ID=
FIREBASE_CLIENT_EMAIL=
FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
FIREBASE_DATABASE_URL=

NEXT_PUBLIC_FIREBASE_API_KEY=
NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=
NEXT_PUBLIC_FIREBASE_DATABASE_URL=
NEXT_PUBLIC_FIREBASE_PROJECT_ID=
NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET=
NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=
NEXT_PUBLIC_FIREBASE_APP_ID=

GOOGLE_SHEETS_CLIENT_EMAIL=
GOOGLE_SHEETS_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
GOOGLE_SHEETS_SPREADSHEET_ID=
```

Google 서비스 계정은 대상 Spreadsheet에 접근 권한이 있어야 합니다. `FIREBASE_PRIVATE_KEY`와
`GOOGLE_SHEETS_PRIVATE_KEY`는 줄바꿈을 `\n`으로 넣고 전체를 큰따옴표로 감쌉니다.

### 6.3 API와 영수증 사업자 정보

```env
API_KEY=
ADMIN_API_KEY=
NEXT_PUBLIC_API_KEY=

NEXT_PUBLIC_RECEIPT_HOTEL_NAME=
NEXT_PUBLIC_RECEIPT_BUSINESS_NAME=
NEXT_PUBLIC_RECEIPT_BUSINESS_NUMBER=
NEXT_PUBLIC_RECEIPT_REPRESENTATIVE=
NEXT_PUBLIC_RECEIPT_ADDRESS=
NEXT_PUBLIC_RECEIPT_PHONE=
```

비어 있는 영수증 사업자 항목은 출력에서 생략됩니다. 키나 관리자 비밀번호는 이 문서에 적지 않습니다.

### 6.4 Bixolon과 일반 지폐 장비

property1/3을 포함한 일반 Hardware Server 설정입니다.

```env
PRINTER_PORT=COM2
ACCEPTOR_PORT=COM4
DISPENSER_PORT=COM5
```

- Bixolon 통신 속도는 현재 Hardware Server에서 `115200`을 사용합니다.
- 새 설치에서는 `PRINTER_PATH`가 아니라 `PRINTER_PORT`를 사용합니다.
- 실제 COM 번호는 Windows 장치 관리자에서 확인합니다.
- 하나의 COM 포트는 한 프로그램만 열 수 있습니다.

### 6.5 캠프·비치 B동 통합 현금 보드와 Windows 프린터

통합 보드는 **property4, property3 + `KIOSK_BUILDING=B`, property1 + `KIOSK_BUILDING=D`**에서 선택합니다.
비치 A동, C동, 카리브의 개별 장비 경로는 이 선택 조건에 포함되지 않습니다.
기존 원플러스 개별 장비를 쓰는 D동 PC는 `KIOSK_HARDWARE=oneplus`로 고정되어 있어야 기존 경로를 유지합니다.

비치 D동 1층(2026-10-26, `property1-kiosk-d1-32`, ia32)은 B동과 같은 MULTI3400 경로를 씁니다.
보드 ONEPLUS MULTI 3400 Rev.A1 COM3(9600 8N1), BD1은 **1만원권**(`MULTI3400_BD1_VALUE` 기본 10000),
프린터는 REXOD RX831-H(COM4, 115200 8N1 DTR)를 Windows 드라이버 `REXOD RMP-8300`으로 설치해 RAW 인쇄합니다.
프린터 이름에 `REXOD` 또는 `RMP-8300`이 들어 있으면 자동 검색합니다. 보드는 권종을 거부할 수 없으므로
1천·5천원 차단은 지폐 인식기 자체 설정으로 하며, 수납된 소액권은 B동과 같이 금액으로 인정합니다.
포트 우선순위는 `BAC2400_PORT` → `BOARD3400_PORT` → 기본 COM5입니다.
현장 포트는 환경변수나 **외부기기 등록 → BAC-2400 / 3400 통합 보드**에서 지정합니다.

B동 현장 확인값(2026-10-13): `property3-kiosk-b-32`, Windows ia32, COM5,
제조사 데모 MULTI3400 v1.1 / IO board 0x12(1.2), 방출기 ONEPLUS OBC-400 V1.2 SO DC24V.
이 모델·버전 표시는 BAC-2400 V1.3의 프로토콜과 동일하다는 증거가 아닙니다.

```env
# 소스 실행형 B동 PC의 .env.local 또는 설치형 최초 등록 설정
KIOSK_PROPERTY_ID=property3
KIOSK_BUILDING=B
KIOSK_DEVICE_ID=property3-kiosk-b-32
BAC2400_PORT=COM5
# 자동 검색으로 찾지 못할 때만 Windows 큐의 정확한 이름 지정
WOOSIM_PRINTER_NAME=WSP-CP383
# 선택: 인쇄 끝에서 커터까지 공급할 길이 (0~30mm, 기본 12mm)
WOOSIM_CUT_FEED_MM=12
```

B동에서는 `ACCEPTOR_PORT` / `DISPENSER_PORT`를 사용하지 않습니다. 설치형 앱은 기존
암호화 장비 설정을 읽으므로 `.env.local`만 바꿔도 기존 설정은 바뀌지 않습니다.
**외부기기 등록**에서 통합 보드 포트와 WOOSIM 프린터 이름을 저장하고 앱 재시작이 필요합니다.
`WOOSIM_CUT_FEED_MM`은 로컬 환경 설정값이며 외부기기 등록 화면의 항목은 아닙니다.

캠프 설정:

```env
BAC2400_PORT=COM5

# 자동 검색으로 찾지 못하거나 SAM4S 프린터가 여러 개일 때만 지정
SAM4S_PRINTER_NAME=SAM4S GCUBE-102

# 선택: 양수는 오른쪽/아래쪽, 음수는 왼쪽/위쪽으로 이동
SAM4S_OFFSET_X_MM=0
SAM4S_OFFSET_Y_MM=0
```

`BOARD3400_PORT`는 `BAC2400_PORT`가 없을 때 사용하는 이전 호환 이름입니다. 새 설정에서는
`BAC2400_PORT`를 사용합니다. SAM4S 드라이버가 사용하는 COM 포트는 Windows 프린터 속성에서
설정하며, 앱이 그 COM 포트를 직접 열지 않습니다.

두 통합 보드 경로는 현재 9600 8E1, BV1 권종 카운터 `0x18`, 상태 `0x1B`, BD1 인덱스 2를
사용합니다. 1만원·5만원만 금액으로 인정하고 1천원·5천원 수납 흔적은 오류로 보존하여 투입을
중지합니다. 소프트웨어의 중지가 물리적 권종 거부를 보장하지 않으므로 데모의 권종 설정과
대조해야 합니다. 상태만 온 응답을 금액으로 환산하지 않습니다.
부분 필드·알 수 없는 상태값·누적/회차별 지급 수량을 구분할 증거가 없는 응답은 성공이 아닙니다.
`FE` 프레임을 사용하는 과거 3400 구현과 자동 교체하지 않으며, 이 프레임은 호환 미확인으로 기록합니다.
펌웨어 조회 명령은 규격 미확보로 보내지 않습니다. 응답의 `0x14` / `0x1B` 필드는 로그·현금 통신 점검에
원문으로 남기고 버전은 미확인으로 표시합니다. 데모 버전을 코드가 읽어 확인한 값으로 표시하지 않습니다.

### 6.6 Toss Front 결제

WebSocket 방식:

```env
TOSS_FRONT_TRANSPORT=websocket
TOSS_FRONT_WS_URL=ws://프론트-IP:9000/kiosk
TOSS_FRONT_PAIRING_KEY=16자-이상의-동일한-키
```

Serial 방식:

```env
TOSS_FRONT_TRANSPORT=serial
TOSS_FRONT_SERIAL_PATH=COM3
TOSS_FRONT_SERIAL_BAUD_RATE=115200
TOSS_FRONT_PAIRING_KEY=16자-이상의-동일한-키
```

`TOSS_FRONT_TRANSPORT=auto`이면 설정된 연결을 우선 사용하고 가능한 다른 방식으로 재시도합니다.
키오스크와 Toss Front 플러그인의 pairing key는 같아야 합니다.

### 6.7 설치형 앱에서 외부기기 등록

키오스크 화면에서 `Ctrl+Shift+Backspace`를 누르면 기존 관리자 비밀번호 창이 열리고,
인증 후 관리자 웹 화면으로 이동합니다. `Ctrl+Shift+M`은 테스트용 마우스 커서를
표시/숨김 전환하며 앱을 다시 열면 기본 숨김 상태로 돌아갑니다.

장비 설정 화면이 포함된 설치형 앱에서는 관리자 모드 → **외부기기 등록**을 엽니다.
관리자 비밀번호를 입력하면 이 PC에 저장된 연결 방식과 장비 포트를 볼 수 있습니다.
property1과 property3 A동은 Bixolon, property3 B동은 WOOSIM WSP-CP383을 사용합니다.
property3 B동은 통합 현금 보드 포트·WOOSIM 프린터 이름, property4는 통합 보드·SAM4S 프린터,
property2는 토스 프론트 연결 항목만 표시합니다. COM 포트 목록과 Windows 프린터 목록은
선택을 돕기 위한 것이며, 감지되지 않은 장비의 포트도 직접 입력할 수 있습니다.

토스 프론트의 시리얼 연결은 키오스크 쪽 COM 포트·통신 속도와 프론트 플러그인 쪽 설정을
각각 일치시켜야 합니다. 페어링 키는 읽기 화면에 표시되지 않으며, 변경할 때만 새 값을 입력합니다.
한 COM 포트에 여러 장비를 지정할 수 없습니다. SAM4S의 COM 포트는 앱 화면이 아니라
Windows 프린터 속성에서 지정합니다.

저장된 값은 장비 등록 때 만든 암호화 설정에만 반영됩니다. 실행 중인 장비 연결은 즉시
변경되지 않으므로, 결제·예약 처리가 없는 때 앱을 정상 종료하고 다시 실행한 후 관리자 모드의
**기기 연결 상태**와 테스트 출력을 확인합니다. 최초 등록 뒤에는 `.env.local`을 편집하거나
새 설치파일을 덮어 설치해도 이 암호화 설정이 자동으로 바뀌지 않습니다. 이 화면을 사용하려면
화면 기능이 포함된 새 설치형 앱 버전으로 먼저 업데이트해야 합니다.

## 7. 실행과 종료

### 정상 운영 실행

운영 PC에서는 저장소 루트의 다음 파일을 실행합니다.

```powershell
.\run_kiosk_auto.bat
```

이 파일은 기존 `.next` 빌드가 없을 때만 자동 빌드하고, Next.js 서버와 Electron을 실행합니다.
Git pull 후에는 이전 빌드가 남아 있을 수 있으므로 반드시 먼저 `npm.cmd run build`를 실행합니다.

개발 모드는 다음 명령을 사용합니다.

```powershell
npm.cmd run electron:dev
```

개발 모드는 느린 `HEAD / 200` 로그나 개발용 재빌드가 반복될 수 있으므로 실제 운영에는 사용하지 않습니다.

### 종료

Electron 창과 Next.js 명령창을 정상 종료합니다. 전용 키오스크 PC에서만 필요하면
`stop-kiosk.bat`를 사용할 수 있지만, 이 파일은 PC에서 실행 중인 모든 Node/Electron 프로세스를
종료하므로 다른 프로그램이 함께 실행되는 PC에서는 사용하지 않습니다.

## 8. GitHub 업데이트 반영

### 개발 PC

1. 원격 배포 브랜치를 fetch합니다.
2. 작업 전 기존 변경을 확인합니다.
3. 한 기능만 수정하고 관련 테스트와 운영 빌드를 실행합니다.
4. 해당 파일만 스테이징하여 한 커밋으로 만듭니다.
5. `origin/main`에 push합니다.

### 키오스크 PC

프로그램을 종료하고 저장소 루트에서 확인합니다.

```powershell
git branch --show-current
git status --short
```

브랜치가 맞고 추적 파일 변경이 없을 때만 진행합니다.

```powershell
git pull --ff-only origin main
npm.cmd install
npm.cmd run build
.\run_kiosk_auto.bat
```

`package.json`과 `package-lock.json`이 바뀌지 않은 업데이트라면 `npm.cmd install`은 생략할 수 있습니다.
`.env.local`은 Git 대상이 아니므로 pull 후에도 해당 PC 설정이 유지됩니다.

## 9. 주요 업무 흐름

### 기존 예약 체크인

1. 고객명 또는 Toss Front QR로 Google Sheets 예약을 조회합니다.
2. 객실번호와 숙소 정보를 이용해 현재 property에서 처리 가능한 예약인지 확인합니다.
3. 체크인을 확정하면 `Reservations` 시트의 상태와 체크인 시간을 갱신합니다.
4. Firebase PMS 대기열에 객실번호, 고객명, 체크인 날짜를 추가합니다.
5. 객실번호와 비밀번호를 표시하고 해당 property의 방식으로 영수증을 인쇄합니다.

### 현장예약

1. Firebase에서 현재 공실을 가져옵니다.
2. PMS가 Firebase `kiosk_sales_config`에 저장한 판매 여부, 판매 시간, 숙박·대실 현금·카드 요금을 적용합니다.
3. 결제 정보를 검증하고 같은 카드 결제가 중복 사용되지 않도록 선점합니다.
4. Google Sheets의 `Reservations` A:N에 숙소명과 예약 경로 `키오스크`로 예약을 저장하고, 예약번호와 14개 항목을 다시 읽어 확인합니다.
5. Firebase 객실 상태를 `사용 중`으로 변경하고 PMS 대기열에 추가합니다.
6. 결제·객실 정보가 포함된 영수증을 출력합니다.

저장 응답이 성공이어도 열 위치·금액 등 기록이 다르거나 같은 예약번호가 중복되면 완료하지 않습니다.
`예약·결제 처리 결과를 확인 중` 안내가 나오면 새로 결제하지 말고 같은 거래의 상태를 재확인합니다.
관리자가 기록을 복구한 뒤에도 기존 요청으로 확인하며, 예약을 다시 추가하지 않습니다.

현장예약의 입·퇴실 시각은 `Reservations` 시트 H/I에 `YY.MM.DD/HH:MM` 형식으로
기록합니다. 입실 시각은 결제 완료 시각이고, 대실 이용 시간과 숙박 퇴실 시각은 PMS의
키오스크 판매 설정을 따릅니다.

PMS의 객실별 판매 유형은 `숙박`, `대실`, `숙박/대실`, `판매불가`입니다. 허용된
유형 중 0원보다 큰 결제 요금이 있는 유형만 노출하며, 기존 숙소·결제수단 제한은 유지합니다.
PMS에서 숙소별 대실 판매 마감·이용시간과 **현장판매 숙박 퇴실시간(기본 11:00)**을
변경할 수 있습니다. 시간 정책 변경은 이후 새로 만드는 현장예약에 적용됩니다.
다른 플랫폼·PMS 예약 및 이미 생성된 현장예약은 `Reservations` I열에 기록된 개별
퇴실 날짜·시간을 그대로 조회·표시·출력합니다. 기록에 시간이 없을 때만 11:00으로 보완하며,
현재 현장판매 정책으로 기존 예약의 퇴실시간을 덮어쓰지 않습니다.

`kiosk_sales_config`가 아직 없는 숙소는 호환성을 위해 기존 `pms_status` 요금과 기본 시간
정책을 사용합니다. 기본값은 대실 180분, 숙박 퇴실 11:00이며 property1·property3의
대실은 00:00~21:00, property2·property4의 대실은 종일 허용입니다.

PMS 설정으로 판매를 허용해도 객실이 실제 `공실`이어야 하며, 현장 프로그램이 객실을
판매 불가로 표시했거나 자판기 판매를 막은 객실은 키오스크에 나타나지 않습니다. 결제 직전
서버가 상태·판매시간·설정요금을 다시 확인하므로 화면을 오래 열어 둔 경우에도 최신 설정이
최종 적용됩니다.

현장예약과 체크인 SMS 발송은 현재 소스에서 비활성화되어 있습니다.

## 10. 프린터 운영

### 10.1 property4 SAM4S GCUBE

현재 property4는 Web Serial이 아니라 Windows 프린터 드라이버를 사용합니다.

1. SAM4S GCUBE 드라이버를 설치합니다.
2. Windows 프린터 목록에서 장치가 보이는지 확인합니다.
3. 프린터 속성의 포트를 실제 연결된 COM 포트로 지정합니다.
4. 드라이버 테스트 페이지와 메모장 한글 인쇄가 정상인지 먼저 확인합니다.
5. 드라이버/유틸리티에서 KOR 글꼴과 80mm 용지, 작업 종료 시 용지 공급·자르기를 설정합니다.
6. 앱의 관리자 화면에서 `객실 정보 영수증 인쇄`를 실행합니다.

앱은 `SAM4S_PRINTER_NAME`이 있으면 정확히 일치하는 장치를 사용하고, 없으면 이름에
`SAM4S`와 `GCUBE`가 포함된 프린터를 자동 선택합니다. Windows GDI가 `맑은 고딕`으로
한글과 크기·굵기를 렌더링하며, 프린터의 물리 절단은 Windows 드라이버 설정이 처리합니다.

출력이 좌우 또는 상하로 밀리면 `.env.local`의 `SAM4S_OFFSET_X_MM`,
`SAM4S_OFFSET_Y_MM`을 1~2mm 단위로 조정하고 앱을 완전히 재시작합니다. 현재 인쇄 코드는
프린터 드라이버의 hard margin을 자동 보정하므로 큰 값을 먼저 넣지 않습니다.

인쇄하지 않고 한글 렌더러만 검사:

```powershell
node electron\sam4s-receipt.js
powershell.exe -NoProfile -ExecutionPolicy Bypass -File electron\sam4s-print.ps1 -CheckOnly
```

정상 출력은 각각 `SAM4S receipt self-check passed`, `SAM4S GDI self-check passed`입니다.

### 10.2 property3 B동 WOOSIM WSP-CP383

B동 PC에 WOOSIM Windows 프린터 드라이버를 설치하고 프린터 테스트 페이지를 확인합니다.
앱은 Windows 프린터 이름에서 `WSP-CP383`을 검색합니다. 이름이 다르면 관리자 모드 →
**외부기기 등록**에서 정확한 프린터 이름을 선택한 뒤 앱을 재시작합니다.
이 경로는 Bixolon COM 포트를 사용하지 않습니다.

B동 인쇄는 `woosim-print.ps1`에서 기존 한글 GDI 레이아웃을 576도트 비트맵으로 렌더링한 뒤,
같은 Windows 프린터 큐에 `RAW` 문서 하나로 `ESC *` 이미지와 `GS V 0` 전체 커팅 1회를 보냅니다.
GDI 드라이버의 문서 끝 커팅을 사용하는 PrintDocument를 호출하지 않아 드라이버 커팅과 중복하지 않습니다.
내용 높이만 인쇄하고 마지막 공급은 `WOOSIM_CUT_FEED_MM`(기본 12mm)로 조정합니다.
부분 쓰기·스풀 실패·30초 제한 초과 시 실패로 보고하며 이미지/커팅 작업을 자동 재전송하지 않습니다.
실제 용지 배출·절단 여부는 스풀 완료와 별도로 현장에서 확인해야 합니다.

무장비 검사: `powershell.exe -NoProfile -File electron/woosim-print.ps1 -CheckOnly`.
한글 비트맵, 비트 순서, 밴드 경계, 커팅 1회 구성을 검사하며 프린터를 열지 않습니다.
명령 근거: [WOOSIM Command Manual 2.6](https://woosim.com/upload/catalog_20151030173214_949835.pdf)의
`ESC *` 비트 이미지와 `GS V n`(0 전체 / 1 부분) 커팅. WSP-CP383 현장 펌웨어의 동작 확인은 별도입니다.
캠프 SAM4S는 기존 GDI PrintDocument와 드라이버 커팅 설정을 유지하고, Bixolon은 기존 SDK CutPaper를 유지합니다.

### 10.3 Bixolon

Bixolon은 Python Hardware Server가 `hardware_server/bin/BXLPAPI_x64.dll` 또는 32비트 DLL을
불러와 COM 포트로 연결합니다. 한글은 Windows SDK의 KS5601 코드페이지 949로 보내며,
인쇄 후 SDK의 `CutPaper`를 실행합니다.

설치형 1.3.10부터 SDK를 `resources/hardware/_internal/bin`에 반드시 포함하고,
배포 검증에서 해당 비트수의 DLL을 실제 로딩합니다. 1.3.9 설치파일에서는 SDK 누락이 확인됐습니다.
SDK가 없는 경우 Windows에 프린터가 표시되더라도 앱의 SDK 인쇄 경로는 동작하지 않을 수 있습니다.

현장 확인 순서:

1. 전원·용지·덮개를 확인하고 FEED 버튼이 있는 모델은 용지 이송을 확인합니다.
2. 관리자 모드의 `프린터 테스트` → `테스트 인쇄`에서 실제 종이와 절단을 확인합니다.
3. 인쇄 서버 연결이나 명령 전달 표시는 실제 프린터 출력 성공을 보장하지 않습니다.
4. SDK 포함 버전에서도 출력이 없으면 실제 COM 번호와 `PRINTER_PORT`, 통신 속도 `115200`,
   케이블과 다른 프로그램의 포트 점유를 확인합니다. COM2는 기본값이며 현장 번호로 단정하지 않습니다.

앱을 완전히 종료한 상태에서만 단독 테스트를 실행합니다.

```powershell
python hardware_server\test_bixolon_korean.py --port COM2
```

앱과 테스트 프로그램을 동시에 실행하면 같은 COM 포트를 두 프로그램이 열 수 없어 실패합니다.

## 11. 현금 장비와 Hardware Server

현금 장비 점검은 관리자 모드의 **현금 통신 점검**(`cash-device-diagnostics`)을 사용합니다.
옛 **지폐 인식기**, **지폐 방출기** 테스트 탭과 하위 설정·진단 화면은 제거했습니다.
포트와 프린터 등록은 **외부기기 등록**, 카드키 작업은 **카드키**에서 수행합니다.

1.3.8부터 관리자 모드의 **현금 통신 점검**에서 초기화/투입 중지 응답을 돈 없이 각각 확인하고
저장된 통신 기록을 읽을 수 있습니다. [절차와 로그 해석](CASH_DIAGNOSTICS.md)을 따릅니다.

1.3.9부터 현금 결제 완료/취소 시 초기화 후 최소 3.5초를 기다리고 장비의 대기 상태를 조회합니다.
준비 상태와 투입 중지 응답이 확인되어야 입실 또는 현금 반환 절차로 진행합니다.
`[RESET]`은 초기화 응답 또는 준비 상태 미확인, `[STOP]`은 투입 중지 응답 미확인을 뜻합니다.

- Electron이 Hardware Server를 자동 시작하고 `ws://localhost:8082`에 연결합니다.
- property4와 property3 B동은 `BAC2400_PORT`의 통합 보드 경로로 BV1/BD1을 제어합니다. MULTI3400 v1.1 호환은 현장 검증 대상입니다.
- 다른 property는 `ACCEPTOR_PORT`와 `DISPENSER_PORT`를 각각 사용합니다.
- property4에서는 Hardware Server가 SAM4S를 열지 않으며 프린터는 Windows 드라이버가 담당합니다.

화면 예외는 짧은 안내 뒤 10초 후 첫 화면을 다시 엽니다. Electron 화면 프로세스 종료와
10초 이상 무응답도 자동 재로딩하며 반복 오류에는 최대 60초까지 재시도 간격을 늘립니다.
결제 저널과 저장된 체크인 기록은 지우지 않고 기존 복구 절차에서 확인합니다.

PMS에서 Hardware Server 재시작을 요청하면 관리자 화면·화면 장애 중에도 거래가 없을 때
서버를 재시작할 수 있습니다. 무응답 시간만으로 자동 재시작하지 않습니다.
결제 세션·저널 또는 미확인 결제 상태, 카드 이동·미완료 카드 작업,
진행 중 장비 명령, 결제 복구, 업데이트 중에는 재시작하지 않습니다. 개별 장비 초기화는
기존처럼 첫 화면 대기 조건을 유지합니다.

장치가 반응하지 않으면 다음 순서로 확인합니다.

1. Windows 장치 관리자에서 COM 번호 확인
2. 다른 프로그램이 같은 COM 포트를 사용 중인지 확인
3. `.env.local`의 포트 확인 후 앱 완전 재시작
4. 설치형은 관리자 모드의 **현금 통신 점검 → 기록 읽기**에서 로그 경로와 송수신 확인
5. 앱을 종료한 뒤 `python hardware_server\serial_check.py`로 포트 접근 가능 여부 확인

## 12. Toss Front 플러그인

`toss-front-plugin`은 Toss Place 개발자센터에 ZIP으로 직접 업로드하는 플러그인입니다.

1. 플러그인 파일이 ZIP 최상단에 오도록 압축합니다.
2. Toss 개발자센터의 개발 배포에 업로드합니다.
3. 필요한 ACL에 `https://cdn.tossplace.com`, `https://static.toss.im`을 등록합니다.
4. Front 설정 화면과 키오스크 `.env.local`에 동일한 pairing key를 입력합니다.
5. WebSocket이면 Front IP와 9000 포트, Serial이면 실제 COM 포트를 확인합니다.

예약 QR은 `AGAIN:RESERVATION:<예약번호>` 형식을 사용합니다. 카드 테스트는 실제 승인이
발생할 수 있으므로 승인번호와 시각을 기록하고 테스트 직후 승인취소를 확인합니다.
플러그인 변경 및 ZIP은 현재 Git 배포와 분리하여 로컬에서 관리합니다.

## 13. 배포 후 필수 점검

코드가 빌드됐다는 것만으로 키오스크 배포를 완료 처리하지 않습니다.

- 시작 위치와 property가 올바른지 확인
- 예약자 이름 조회와 property 불일치 안내 확인
- 승인된 테스트 예약으로 체크인 완료 확인
- 공실·PMS 요금 로딩 확인
- 안전한 테스트 데이터가 있을 때만 현장예약·결제 확인
- Google Sheets 체크인/현장예약 기록 확인
- Firebase 객실 상태와 PMS 대기열 확인
- 실제 영수증의 한글, 글자 크기, 정렬, 용지 공급, 절단 확인
- 현금 장비와 Toss Front 연결 상태 확인

실제 고객 데이터가 바뀌는 검사는 승인된 테스트 예약이 있을 때만 수행합니다.

## 14. 문제 해결

### PowerShell에서 `npm.ps1` 실행이 차단됨

`npm` 대신 `npm.cmd`를 사용합니다.

### 화면이 로딩되지 않음

- Next.js 서버가 `http://localhost:3000`에서 실행 중인지 확인
- `.env.local`의 Firebase/Google 키와 property 값 확인
- 개발 모드가 아닌 운영 빌드로 재확인
- Electron 명령창의 `did-fail-load` 또는 API 오류 확인

### property4에서 종이가 조금만 나오고 빈 상태로 잘림

- Windows 테스트 페이지와 메모장 한글 인쇄부터 확인
- 설치된 프린터 이름과 `SAM4S_PRINTER_NAME` 확인
- 드라이버의 용지 폭, 공급·자르기 설정 확인
- 명령창의 `[SAM4S] Native Windows print requested`와 실패 메시지 확인
- 앱이 아닌 일반 브라우저로 실행 중인지 확인. 운영은 Electron으로 실행

### SAM4S 출력이 좌우로 밀림

- `SAM4S_OFFSET_X_MM`을 작은 단위로 조정
- Y 방향도 밀리면 `SAM4S_OFFSET_Y_MM` 조정
- 매번 앱을 완전히 재시작하고 같은 테스트 영수증으로 비교

### Hardware Server가 연결되지 않음

- Python과 `hardware_server/requirements.txt` 설치 확인
- 8082 포트를 다른 프로세스가 사용 중인지 확인
- Electron이 이미 실행 중일 때 Hardware Server를 수동으로 중복 실행하지 않음

### `git pull`이 거부됨

- `git status --short`로 키오스크 PC의 수정 파일 확인
- `.env.local`은 ignore되므로 원인이 아님
- 수정 파일을 자동 reset하거나 삭제하지 말고 개발 PC와 비교하여 원인을 확인

## 15. 문서 역할

- `docs/KIOSK_OPERATIONS_GUIDE.md`: 설치·운영·장비·배포의 최신 기준 문서
- `AGENTS.md`: Codex가 따라야 하는 Git 및 작업 안전 규칙
- `toss-front-plugin/README.md`: Toss Front 플러그인 업로드와 QR 사용 설명
- 그 밖의 `docs/*.md`: 과거 구조 또는 특정 기능 참고 자료. 충돌 시 이 통합 가이드 우선

프로그램의 배포 방식, 환경변수, property별 하드웨어 또는 실행 명령이 변경되면 기능 변경과
같은 커밋에서 이 문서도 함께 갱신합니다.

## 안내 음성 볼륨

비치스테이(`property1`, `property3`) 키오스크는 Windows 음소거를 자동으로 풀고 볼륨을 70%로 유지한다. 30초마다, 그리고 안내 음성을 재생할 때 확인하며 값이 다를 때만 바꾼다. 다른 숙소는 기본으로 Windows 설정을 그대로 둔다.

볼륨은 관리자 화면의 **외부기기 등록 → 안내 음성 볼륨**에서 PC별로 바꾼다(`KIOSK_SOUND_VOLUME`: `off`, `30`~`100`). 저장하면 바로 적용된다. 키오스크 PC에서 볼륨을 직접 조절하려면 먼저 `Windows 설정 그대로`를 고른다. 소스 실행형은 관리자 화면의 장비 설정을 쓸 수 없으므로 `.env.local`의 `KIOSK_SOUND_VOLUME`을 고치고 재시작한다.

Windows 기본 출력 장치만 조절한다. 스피커 전원·배선, 스피커 자체 볼륨, 잘못 지정된 기본 출력 장치, 볼륨 믹서에서 앱만 음소거한 경우는 현장이나 원격 화면에서 확인한다.
