# 유저봇 콘텐츠 처리와 이미지 API

2026-12-11 운영 반영 완료: API Jenkins #87 (`40f53fc`), 채팅 서버 #88 (`ddf3de5`). 실제 봇 토큰으로 기능 조회·PNG 업로드/공개 다운로드·이미지 채팅·링크 카드와 link-update 수신을 확인했습니다. 임시 검증 봇은 폐기/삭제했습니다.

## 봇용 기능 조회

`GET /user-bots/capabilities` (`https://mycast.xyz:9011`)

인증 헤더: `Authorization: Bearer <mub_... 봇 토큰>`. 소유자 세션 키로 호출하지 않습니다. 토큰을 URL, 로그, 코드에 기록하지 마세요.

응답은 schemaVersion, authentication, apiBase, endpoints, imageUploadLimits, websocket, httpErrors로 구성된 JSON입니다. 봇에서 시작·서버 재연결 시 조회하고 인식하지 못하는 필드는 무시합니다. 이 API는 해당 봇 토큰으로 사용할 수 있는 기능만 안내합니다. 소유자용 봇 생성·수정·토큰 관리 API 권한을 부여하지 않습니다.

## 이미지 파일 업로드

`POST /user-bots/images`, 같은 Bearer 인증. 파일 원본 바이트를 HTTP 본문으로 보냅니다.

- Content-Type: image/png, image/jpeg, image/gif, image/webp
- 최대 8MiB, 소유자당 분당 6회 및 동시 1개, 서버 전체 동시 2개
- 수신 제한 60초, 외부 이미지 제공자 요청 제한 60초
- 기존 첨부 업로드 공용/소유자 대역폭 제한과 유동 정책 공유(기본 1MiB/s 및 총 5MiB/s)
- SVG, 압축된 HTTP 본문, multipart, JSON, base64 본문 불가. 내용의 이미지 시그니처도 검사합니다.

성공은 201 및 `{url,hash,mimeType,width,height}`입니다. 이 요청만으로 채팅은 발송되지 않습니다.

```powershell
# MYCAST_BOT_TOKEN 환경변수와 image.png 파일을 준비한 뒤:
curl.exe --fail-with-body -X POST 'https://mycast.xyz:9011/user-bots/images' `
  -H "Authorization: Bearer $env:MYCAST_BOT_TOKEN" `
  -H 'Content-Type: image/png' --data-binary '@image.png'
```

반환된 url을 인증된 WebSocket에 전송합니다.

```json
{"commandType":"user-bot-chat","resource":{"type":"image","msg":"https://i.imgur.com/example.png"}}
```

chat 타입은 기존 사람의 텍스트/이모지/URL 자동 가공을 공유합니다. image(photo 별칭)는 확장자 없는 이미지 URL에 유용합니다. 일반 링크 제목/썸네일은 후속 link-update 이벤트를 처리해야 합니다. 봇/소유자 식별 정보는 실시간 응답과 기록에 보존합니다.

400 빈 본문·잘못된 요청, 401 토큰 무효·폐기·만료·소유자 비활성, 413 용량 초과, 415 형식 불일치, 429 호출/동시 제한(Retry-After), 503 DB·외부 이미지 제공자 실패입니다. 업로드 중 폐기된 토큰은 외부 저장 전에 다시 검사합니다. 중간에 연결이 끊겼다면 업로드가 끝났는지 모를 수 있으므로 무한 재전송하지 마세요.

기존 PhotoHandler/Imgur를 재사용하고 소유자의 갤러리에 등록합니다. 외부 이미지 서비스에 파일이 전달되며 고정 보관 기한을 보장하지 않습니다. DB 스키마 변경과 user-bot-prepare 재실행은 필요 없습니다.

## 배포·검증

API 저장소와 채팅 서버 저장소의 두 변경이 모두 필요합니다. 검토/승인 후 Git 푸시 → 기존 Jenkins vega-api-server → vega-main-chat-server 순서로 배포합니다. 기존 Jenkins 설정 변경은 없습니다. 웹·Windows는 기존 image/link 형식을 사용하므로 변경하지 않습니다.

로컬 검사: API `node node_modules/vitest/vitest.mjs run src/manager/server/route/userbot/UserBotMediaRouter.test.ts`; 채팅 `node node_modules/vitest/vitest.mjs run src/app/models/userbot/UserBotMedia.test.ts`.

배포 후에는 실제 토큰으로 capabilities 조회 → 소형 PNG 업로드 → image 채팅 전송 → 링크 채팅/제목 갱신 → 웹/Windows 표시와 봇/소유자 표시를 확인합니다. 운영 서버 파일은 SSH로 직접 수정하지 않습니다.

## 봇 방송

웹과 Windows 앱의 **내 봇**에서 방송 서버와 봇 스트림 키를 확인합니다.
OBS 설정 → 방송 → 서비스 ‘사용자 지정’에서 서버와 스트림 키를 각각 입력합니다.
봇 프로그램은 기존 봇 토큰으로 GET /user-bots/stream 을 요청하면 됩니다.

~~~json
{"server":"rtmp://mycast.xyz/live","streamKey":"bot0123456789ab4cde80123456789abcde"}
~~~

위 값은 예시입니다. 스트림 키는 공개 채널 식별자이며 채팅 토큰을 OBS에 입력하지 않습니다.
소유자와 봇의 채팅 접속은 필요하지 않습니다. 채팅 토큰을 폐기하거나 재발급해도 채널은 유지됩니다.
봇 삭제 후에는 체커 목록에서 사라지지만 송출 자체는 OBS에서 중지해야 합니다.
