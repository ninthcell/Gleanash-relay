# Gleanash 릴레이

[English](README.md) | **한국어** | [日本語](README.ja.md) | [简体中文](README.zh.md)

Gleanash의 릴레이입니다. 방(room)마다 Durable Object 하나를 두는 Cloudflare Worker이고, WebSocket Hibernation API를 씁니다.

Gleanash는 서버가 없는 종단간 암호화 이미지 라이브러리입니다. 한 라이브러리의 기기는 저마다 전체 복제본을 가지고, 가능하면 서로 직접(WebRTC) 동기화합니다. 릴레이는 그 가운데의 작은 부품입니다. 한 라이브러리의 기기들이 방에서 **서로를 찾게** 해 주고, 직접 연결이 안 될 때 **프레임을 대신 전달**합니다. 프레임은 기기끼리 이미 암호화·인증되어 있으므로 릴레이는 내용을 알 수 없는 바이트를 전달할 뿐입니다. 아무것도 저장하지 않고, 아무것도 읽을 수 없고, 아무것도 기록하지 않습니다(코드에 `console` 출력이 없고 Workers Logs도 꺼 둡니다).

이 저장소는 Gleanash 소스 트리의 릴레이 폴더를 공개용으로 복사한 것입니다. Worker와 테스트, 설정만으로 완결되어 있고, 앱은 들어 있지 않습니다.

| 경로 | |
|---|---|
| `src/index.js` | Worker와 `Room` Durable Object (약 300줄) |
| `wrangler.toml` | 배포 설정 |
| `test/relay.test.mjs` | 로컬 `wrangler dev`에 대한 동작 테스트 |
| `test/dev.mjs` | 테스트용으로 릴레이를 로컬에서 띄웁니다 (`node test/dev.mjs 8811`) |

## 프로토콜

```
GET /health                                   -> 200 {"ok":true,"service":"gleanash-relay","protocol":1}
GET /v1/room/<32자리 hex>?id=<peer>&inst=<inst>   (WebSocket 업그레이드)
```

- **room**: 소문자 hex 32자. 방 id는 한 라이브러리의 기기들이 릴레이와 나누는 유일한 값입니다. **id**: 기기의 피어 id, `A-Za-z0-9_-` 1~32자. **inst**: 프로세스마다 다른 인스턴스 id, 같은 문자 1~64자. 잘못된 요청은 `400`, 없는 경로는 `404`, WebSocket 업그레이드가 아니면 `426`, 허용되지 않은 브라우저 origin은 `403`입니다.
- **릴레이 → 클라이언트, 텍스트(JSON)**: 연결할 때 한 번 `{"t":"welcome","you":id,"peers":[..]}`, 기기가 들어오고 나갈 때 `{"t":"join","peer":id}`와 `{"t":"leave","peer":id}`, 받는 쪽이 없을 때 `{"t":"gone","peer":id}`, 새 연결이 거절될 때 `{"t":"dup"}`, 그리고 `{"t":"error","why":..}`.
- **클라이언트 → 릴레이, 바이너리**: `[u8 n][받는 id, n바이트][payload]`.
  **릴레이 → 클라이언트, 바이너리**: `[u8 n][보낸 id, n바이트][payload]`. 보낸 id는 릴레이가 채웁니다. 클라이언트가 보낸 텍스트 프레임은 전달하지 않습니다.
- 텍스트 `ping`은 런타임이 객체를 깨우지 않고 `pong`으로 답합니다.
- **같은 id가 둘일 때.** 같은 인스턴스가 다시 연결하면 옛 소켓을 대체합니다(close `4000`). 조용한 소켓(`STALE_MS` 동안 메시지도 ping도 없음)은 새 연결이 대체합니다(`4002`). 다른 인스턴스의 살아 있는 소켓이 있으면 한 기기의 사본이 둘이라는 뜻이므로 새 연결을 거절합니다(`4001`, `dup`).

| close 코드 | 뜻 |
|---|---|
| `4000` | 같은 인스턴스가 대체함 |
| `4001` | id 중복, 새 연결 거절 |
| `4002` | 오래된 연결을 대체함 |
| `4008` | 방이 가득 참 (`MAX_PEERS`) |
| `4029` | 속도 제한 (`RATE_PER_SEC`, `RATE_BURST`) |
| `4030` | 하루 한도 (바이트 또는 메시지) |
| `4031` | blob 한도 (`BLOB_CAP`) |
| `4400` | 프로토콜 오류 (잘못된 프레임) |

### 릴레이가 페이로드에서 보는 단 하나

릴레이는 미디어를 구별하지 못하지만, 파일 전송에는 상태 없는 한도를 겁니다. 이미 겉을 벗긴 페이로드의 **첫 바이트만** 읽습니다. 릴레이가 알아보는 세션 프레임은 둘입니다.

- `0x11` BLOB: `type(1) tag(4) seq(8) stream(4) offset(8) gmac(16) payload`. 41바이트 헤더 뒤에 파일 조각의 봉인된 바이트가 옵니다.
- `0x05` BATCH: `0x05` 뒤에 `u32 빅엔디언 길이 ‖ 프레임`이 몇 번이든 이어집니다. 배치는 중첩되지 않습니다.

BLOB의 끝(`offset + payload 길이`)이 `BLOB_CAP`을 넘으면 전달하지 않고 보낸 쪽을 `4031`로 닫습니다. 헤더보다 짧은 프레임이나 잘린 배치는 형식 오류이므로 검사를 건너뛰고, 양 끝 기기가 거절하게 둡니다. 릴레이는 항목 id, MIME 형식, 파일 크기, 파일별 상태를 읽지 않고, 아무것도 쓰지 않습니다. `BLOB_CAP`은 클라이언트의 직접 연결 전용 기준(direct-only threshold) 이상으로 정하세요.

## 로컬에서 테스트

Node 18 이상(22로 확인). Cloudflare 계정은 필요 없습니다.

```
npm install
npm test        # wrangler dev를 127.0.0.1:8811, 8812, 8814, 8815에 띄우고, 돌리고, 끕니다
```

`wrangler dev`는 인스펙터용으로 포트 + 1000도 씁니다. `node test/dev.mjs 8811`은 릴레이를 직접 하나 띄웁니다(끌 때까지 실행).

## 배포

Cloudflare 계정이 필요합니다. 시작할 때는 무료 요금제로 충분합니다(무료 요금제의 Durable Object는 SQLite 기반이어야 하고, `wrangler.toml`이 그렇게 선언합니다. 아무것도 저장하지 않습니다).

1. `wrangler.toml`의 `ALLOWED_ORIGINS`에 웹 앱의 origin을 넣습니다(여러 개면 쉼표로 구분, 정확히, `https://`를 붙이고 끝 슬래시는 없이). 네이티브 앱은 `Origin` 헤더를 보내지 않아 항상 허용됩니다. 브라우저는 항상 보내므로 검사합니다(`*`는 모든 origin 허용). 같은 계정의 사용자 도메인을 쓰려면 `routes` 주석을 풉니다.
2. 로그인하고 배포합니다.
   ```
   npm install
   npx wrangler login
   npx wrangler deploy
   ```
   wrangler가 주소 `https://<name>.<서브도메인>.workers.dev`를 알려 줍니다. `<name>`은 `wrangler.toml`의 `name`입니다. 클라이언트가 쓰는 릴레이 origin은 이 주소의 `https`를 `wss`로 바꾼 것입니다.
3. 확인: `curl https://<주소>/health`가 `{"ok":true,"service":"gleanash-relay","protocol":1}`로 답합니다.
4. origin 규칙 확인: 허용된 `Origin`으로 `/v1/room/00000000000000000000000000000000`에 WebSocket 업그레이드 요청을 보내면 `400`(허용됨, 다만 id 없음), 다른 origin이면 `403`입니다.

### Cloudflare 대시보드에서 확인할 설정

- **Workers & Pages → Worker → Settings → Observability**: Workers Logs **끔**(`wrangler.toml`이 `[observability] enabled = false`로 정합니다). 요청 로그의 URL에 방 id가 들어 있기 때문입니다. 같은 이유로 평소에는 `wrangler tail`도 돌리지 마세요.
- **Durable Objects**: 첫 배포 뒤 `Room` 네임스페이스가 생깁니다. 설정할 것은 없습니다. 저장 용량은 0바이트로 유지됩니다.
- **Security → WAF → Rate limiting rules** (공개 출시에는 권장. 사용자 도메인이 필요하고 `workers.dev`에서는 쓸 수 없음. 무료 요금제는 규칙 하나): WebSocket 업그레이드에 규칙 하나를 겁니다. 예: `/v1/room/`으로 시작하는 경로에 IP당 10초에 60회까지, 넘으면 10초 차단. 연결 시도(페어링 코드 추측, 방 가득 참 악용, 한 클라이언트가 방을 많이 여는 일)를 Worker에 닿기 전에 막습니다. 릴레이 안의 한도는 방별·연결별이고, IP별 한도는 이 규칙뿐입니다.
- **요금제**: 공개 출시에는 **Workers Paid**를 쓰세요. 무료 요금제의 하루 100,000 요청(들어오는 WebSocket 메시지는 요청 1/20로 셈)은 활성 사용자 천 명쯤에서 바닥나고, 바닥나면 그날은 모두에게 릴레이가 멈춥니다.

### 한도 (`wrangler.toml`의 `[vars]`)

| 변수 | 기본값 | |
|---|---|---|
| `MAX_PEERS` | 16 | 방당 연결 수 |
| `MAX_MESSAGE_BYTES` | 262144 | WebSocket 메시지당(라우팅 헤더 포함) |
| `DAILY_BYTES` | 8589934592 | 방별 UTC 하루 소프트 한도, 메모리에만 있음(방이 쉬면 초기화) |
| `DAILY_MESSAGES` | 200000 | 방별 UTC 하루 수신 메시지 소프트 한도, `DAILY_BYTES`처럼 메모리에만 있음. ping(런타임이 답함)은 세지 않음. 넘으면 `error daily messages`, close `4030` |
| `RATE_PER_SEC` / `RATE_BURST` | 300 / 600 | 연결별 초당 메시지 수(토큰 버킷) |
| `STALE_MS` | 60000 | 조용한 연결은 같은 id의 다른 인스턴스가 대체할 수 있음 |
| `BLOB_CAP` | 10485760 | BLOB 조각당 `offset + payload` 바이트: 넘는 조각은 전달하지 않고 보낸 쪽을 `4031`로 닫음 |

이 값들을 고른 까닭: 들어오는 메시지 20개가 요청 하나로 청구되므로 `DAILY_MESSAGES`는 방 하나를 하루 청구 요청 10,000개로 묶습니다. 보통의 방은 하루 2,000개에도 한참 못 미칩니다. 8 GiB를 64 KiB 조각으로 터널링하면 데이터 메시지 131,072개이고, 200,000은 거기에 배치·크레딧·ack 메시지를 얹을 여유라서 실제 전송이 `DAILY_BYTES`보다 먼저 끊기지 않습니다. `RATE_PER_SEC` 300: 5 MB/s 터널은 64 KiB 메시지로 초당 약 80개가 필요합니다. 하루 한도 둘은 모두 소프트입니다. 메모리에만 있고 방이 hibernate하면 초기화되므로(릴레이는 저장소에 쓰지 않습니다) 남용 비용을 제한할 뿐 엄격한 보장은 아닙니다. 값을 바꾸면 이 단락도 고치세요.

`wrangler.toml`에서 바꾸고 `npx wrangler deploy`를 다시 실행하세요(대시보드의 변수로 둘 수도 있습니다).

## 업데이트

`npx wrangler deploy`를 다시 실행합니다. 새 버전을 배포하면 열려 있던 WebSocket이 끊기지만, 클라이언트가 백오프로 다시 연결하고 세션은 데이터 손실 없이 이어집니다.

## 이 저장소는 어떻게 만들어지나

Gleanash 소스 트리에서 스크립트가 만듭니다. 릴레이 폴더를 복사하고, 소스 트리의 다른 부분을 가리키던 주석을 고쳐 쓴 뒤 결과를 여기에 push합니다. 이곳의 파일을 손으로 고치지 마세요. 다음 동기화 때 덮어써집니다.
