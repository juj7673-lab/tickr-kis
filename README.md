# 한국 주식 시세 중계 서버 설정 안내

TICKR 시세 터미널(`/terminal/`)에 한국 주식 시세를 띄우려면, 한국투자증권 Open API를 대신 호출해 주는 작은 서버가 필요해요. 이 폴더의 코드를 Cloudflare Workers(무료)에 올리면 돼요. 버튼 한 번으로 올릴 수 있어요.

중계 서버가 필요한 이유는 두 가지예요.

- 앱시크릿은 비밀번호와 같아서 공개 웹페이지에 넣으면 안 돼요. 서버가 대신 보관해요.
- 한국투자증권 API는 웹페이지에서 직접 호출하는 방식을 지원하지 않아요.

키가 이미 있으면 5분 정도면 끝나요. 한국투자증권 계좌 개설이 필요하면 그보다 오래 걸릴 수 있어요.

---

## 1단계. 한국투자증권 앱키 발급

1. 한국투자증권 계좌가 없으면 먼저 만드세요. 한국투자증권 앱에서 비대면으로 개설할 수 있어요.
2. [KIS Developers](https://apiportal.koreainvestment.com)에 접속해 한국투자증권 계정으로 로그인하세요.
3. **API 신청**(또는 서비스 신청) 메뉴에서 Open API를 신청하세요.
   - 시세 조회만 할 거라 **실전투자** 계좌로 신청하는 걸 추천해요. 모의투자 키는 초당 호출 한도가 낮아서 시세가 느리게 갱신돼요.
4. 발급이 끝나면 **앱키(App Key)**와 **앱시크릿(App Secret)**이 나와요. 다음 단계에서 쓰니 화면을 열어 두세요.

> 앱키와 앱시크릿은 채팅이나 GitHub에 올리지 마세요. 2단계에서 Cloudflare 화면에만 입력하면 돼요.

## 2단계. 버튼으로 Cloudflare에 올리기

아래 버튼을 누르면 Cloudflare가 이 폴더의 코드를 가져가서 서버를 만들어 줘요. 코드를 복사해 붙일 필요가 없어요.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/juj7673-lab/nagoya-trip/tree/main/kis-worker)

열린 화면에서 할 일은 이것뿐이에요.

1. Cloudflare와 GitHub 계정 연결을 묻는 화면이 나오면 허용하세요.
2. **KIS_APPKEY** 칸에 앱키, **KIS_APPSECRET** 칸에 앱시크릿을 붙여 넣으세요. `KIS_ENV`는 `auto` 그대로 두면 실전투자·모의투자 키를 알아서 구분해요.
3. 나머지 칸(프로젝트 이름, 저장소 이름 등)은 그대로 두고 **Create and deploy**(또는 Deploy)를 누르세요.

1~2분 뒤 배포가 끝나면 `https://tickr-kis.내계정.workers.dev` 같은 주소가 나와요. 이 주소가 중계 서버 주소예요.

> 이 과정에서 내 GitHub 계정에 서버 코드 사본 저장소가 하나 새로 생겨요. Cloudflare가 거기서 코드를 가져가는 방식이라 정상이에요.

### 버튼이 안 될 때 (직접 붙여 넣기)

1. Cloudflare 대시보드 **Workers & Pages** → **Create** → **Create Worker**에서 이름을 `tickr-kis`로 만들고 **Deploy**를 누르세요.
2. **Edit code**를 눌러 코드를 모두 지우고 [`worker.js`](./worker.js) 내용을 붙여 넣은 뒤 **Deploy**를 누르세요.
3. **Settings** → **Variables and Secrets** → **Add**에서 `KIS_APPKEY`와 `KIS_APPSECRET`를 종류 **Secret**으로 추가하세요.

## 선택. 토큰 저장소 연결

없어도 동작해요. 연결해 두면 서버가 접근 토큰을 하루 동안 재사용해서 더 안정적이에요.

1. 왼쪽 메뉴 **Storage & Databases** → **KV** → **Create**에서 이름을 `tickr-kis-tokens`로 만드세요.
2. Worker의 **Settings** → **Bindings** → **Add** → **KV namespace**에서 변수 이름은 `TOKENS`, 네임스페이스는 방금 만든 것을 고르세요.

## 3단계. 동작 확인

Worker 화면에 나오는 주소(예: `https://tickr-kis.내계정.workers.dev`)를 복사해서, 브라우저 주소창에 아래 주소를 차례로 열어 보세요.

- `…/health`: `"ok": true`가 나오면 키가 등록된 거예요.
- `…/index`: 코스피·코스닥 지수가 나오면 한국투자증권 연결까지 된 거예요.
- `…/quotes?codes=005930`: 삼성전자 시세가 나와야 해요.

## 4단계. 시세 터미널에 연결

1. [시세 터미널](https://juj7673-lab.github.io/nagoya-trip/terminal/)을 열고 오른쪽 위 **설정**을 누르세요.
2. **한국 주식 서버 주소**에 Worker 주소를 넣고 **저장**을 누르세요.

Worker 주소는 비밀이 아니에요. Claude에게 알려 주면 사이트 기본값으로 넣어 줄 수 있어요. 그러면 다른 기기에서도 따로 입력할 필요가 없어요.

---

## 알아 두면 좋은 점

- **갱신 주기**: 장중(평일 09:00~15:30)에는 3초마다, 장 마감 후에는 1분마다 시세를 확인해요. 체결마다 받는 웹소켓은 한국투자증권이 `ws://`(비암호화) 주소만 제공해서 웹페이지에서는 쓸 수 없어요.
- **다른 사이트 차단**: 기본 설정으로는 `https://juj7673-lab.github.io`에서만 시세를 받아 갈 수 있어요. 다른 주소를 허용하려면 Text 변수 `ALLOW_ORIGIN`에 쉼표로 구분해 넣으세요.
- **무료 한도**: Cloudflare Workers 무료 플랜은 하루 10만 번 요청까지예요. 한 사람이 하루 종일 켜 둬도 약 2만 번 정도라 충분해요. 여러 명이 동시에 오래 켜 두면 한도에 가까워질 수 있어요.
- **문제 해결**: `/quotes?codes=005930&debug=1`을 열면 한국투자증권이 보낸 원본 응답을 볼 수 있어요. 시세가 비어 있으면 이 내용을 Claude에게 보여 주세요.
