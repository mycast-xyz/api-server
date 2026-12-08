# 일반 파일 첨부

작업 브랜치: `feature/file-attachments`. 보류 중인 user-bot과 독립적으로 운영 main을 기준으로 만든 Git worktree에서 구현했습니다.

- API: `F:/MycastServer/api-file-attachments`
- 웹: `F:/MycastServer/web-file-attachments`
- Windows: `F:/Mycast/work/file-attachments`

## 동작

웹·앱의 파일 첨부 버튼에서 일반 파일을 선택하고 업로드한 뒤 **보내기**를 눌러야 채팅에 전송합니다. Windows의 기본/별도 채팅 창에서는 파일 드롭도 지원합니다. 이미지·MP4 드롭의 기존 경로는 유지합니다.

채팅에는 파일명·크기·만료 시각·다운로드 버튼을 표시합니다. 자동 다운로드나 파일 실행은 하지 않습니다. Windows는 저장 위치를 선택받고 임시 파일로 받은 뒤 전송이 완성되어야 목적 파일을 교체합니다. 실패·취소 시 기존 파일을 보존합니다.

기존 채팅 메시지에 `/file/<UUID>/view` 링크를 보내므로 **채팅 서버 수정·DB 스키마 변경은 필요하지 않습니다**. 구형 클라이언트에서는 일반 링크로 열어 다운로드할 수 있습니다. 원본 파일 URL과 메타데이터는 동영상처럼 추측하기 어려운 공유 링크이며 별도 로그인 없이 내려받을 수 있습니다. 사용자/업로드 목록은 공개하지 않습니다.

## 제한과 설정

| 설정 | 기본값 |
|---|---|
| FILE_MAX_BYTES | 262144000 (250 MiB, 클라이언트도 최대 250 MiB) |
| FILE_USER_BYTES_PER_SECOND | 1048576 (사용자당 1 MiB/초) |
| UPLOAD_TOTAL_BYTES_PER_SECOND | 기존 VIDEO_TOTAL_BYTES_PER_SECOND 값 또는 5242880 |
| TRANSFER_LINK_MBPS | **90 Mbps (송신·수신 각각)** |
| TRANSFER_ADAPTIVE_ENABLED | true (Linux NIC 측정 가능 시 자동 조절) |
| TRANSFER_INTERFACE | 미설정: 가장 낮은 metric의 기본 경로 인터페이스 |
| FILE_DOWNLOAD_USER_BYTES_PER_SECOND | 2097152 (접속 IP당 2 MiB/초) |
| FILE_DOWNLOAD_TOTAL_BYTES_PER_SECOND | 5242880 (일반 파일 다운로드 합산 5 MiB/초) |
| FILE_MAX_CONCURRENT | 일반 파일 업로드 동시 3개, 사용자별 예약 1개 |
| FILE_STORAGE_BYTES | 일반 파일 저장소 최대 2 GiB |
| FILE_RETENTION_SECONDS | **3600 (1시간)** |
| FILE_DIR | 개발: ./data/files, Jenkins: JENKINS_HOME/mycast-data/files |

동영상과 일반 파일은 같은 설정 속도에서는 업로드 전체 버킷 및 사용자 버킷을 공유합니다. `UPLOAD_TOTAL_BYTES_PER_SECOND`로 두 종류의 공통 총속도를 설정할 수 있습니다. 사용자 속도를 따로 다르게 지정하면 각각의 속도 버킷을 사용합니다. 동영상과 일반 파일의 저장소 용량 및 동시 업로드 개수는 별도입니다. 일반 파일 다운로드에도 별도 공통 버킷을 적용합니다. 서로 다른 업로드 총속도를 지정하면 더 낮은 쪽을 공통 제한으로 사용합니다.

### 90 Mbps 기준 자동 대역폭 조절

Linux의 /proc/net/dev 및 기본 경로를 5초마다 읽습니다. Docker bridge·loopback을 합산하지 않으며 방송·다른 프로세스가 사용하는 트래픽도 포함합니다. 송신·수신은 따로 계산하고 20% 여유를 목표로 합니다. 파일 전송 제어만으로 다른 프로세스의 트래픽까지 72 Mbps 이하로 보장하는 것은 아닙니다.

측정 트래픽이 65% 미만으로 30초 유지되면 기본 속도의 1.1배부터 10초마다 0.1배씩 최대 1.5배까지 올립니다. 사용자 업로드는 기본 1 MiB/초 → 최대 1.5 MiB/초, 다운로드 IP당 2 → 최대 3 MiB/초입니다. 각 방향 합산은 기본 5 → 최대 7.5 MiB/초이며, 배경 트래픽을 제외한 80% 목표 잔여 용량으로 다시 제한합니다. 혼잡 증가 시 즉시 상향을 해제·감속하고 회복 시에는 평활화하며 65~80% 중간 구간에서는 기존 상향을 유지해 반복 증감을 피합니다. 극심한 혼잡에서도 버킷 최소 속도는 합산 32 KiB/초이며 공정성·예약 대역폭을 보장하는 OS QoS는 아닙니다. 토큰 버킷은 최대 약 1초 분량의 짧은 버스트를 허용합니다.

측정 실패·카운터 초기화·인터페이스 변경·15초 이상 측정 공백 또는 Linux 외 환경에서는 자동 상향 없이 기본 제한을 유지합니다. TRANSFER_ADAPTIVE_ENABLED=false로 끌 수 있습니다. /file/policy의 traffic에 측정 가능 여부와 회선 가정/상향 계수를 제공합니다. 실제 회선에서 부하를 걸어 측정한 결과는 아니며, 운영 배포 후 인터페이스 및 실제 트래픽을 확인해야 합니다.

다운로드 링크는 공개 공유 링크를 유지하므로 계정 대신 실제 접속 IP별 제한을 사용합니다. NAT 사용자는 한도를 공유하며 임의 X-Forwarded-For는 신뢰하지 않습니다. 프로세스 전체 동시 다운로드 8개·IP당 2개이고 HEAD는 슬롯을 쓰지 않습니다. Range·HEAD·중단/재시도·강제 다운로드 헤더를 유지합니다. 기존 동영상 재생/실시간 방송을 직접 제한하지 않습니다. 감속 중 전송을 위해 일반 파일의 웹·앱·서버 시간 제한은 60분으로 늘렸고 완료 후 1시간 보관은 유지합니다.

빈 파일과 250 MiB 초과 파일은 거부합니다. 저장 파일은 원래 확장자가 아닌 고정 blob 이름을 사용하며 HTTP 응답은 `application/octet-stream`, `Content-Disposition: attachment`, `nosniff`로 강제합니다. HTML 파일을 웹 페이지로 실행하지 않습니다. 서버가 파일을 검사해 악성 여부를 보증하는 기능은 아닙니다.

업로드 완료부터 1시간 후 서버가 다운로드를 거부하고 카드도 만료 상태가 됩니다. 파일 정리는 1분 주기 및 새 업로드 예약 시 수행하므로 디스크에서는 만료 후 보통 1분 이내 삭제합니다. 활성 다운로드/파일 잠금으로 삭제가 실패하면 다음 정리에서 재시도합니다. 기존 동영상의 30일 보관 정책은 바꾸지 않았습니다.

## 배포 준비

기존 Jenkins API 작업의 설정은 변경하지 않습니다. Git의 기존 `jenkins-postbuild.mjs`가 새 `prepare-files.mjs`를 호출해 체크아웃 밖 저장 폴더를 만들고 .env에 없는 FILE 및 TRANSFER 설정만 추가합니다. 기존 동영상 postbuild 검사의 API 단일 fork 프로세스 조건을 유지합니다. API 빌드/배포 → 웹 → Windows 순서로 반영해야 합니다. 실제 배포·푸시·운영 파일/DB 변경은 이번 작업에서 하지 않았습니다.

## 검증

- 서버: 파일 HTTP 검사 **10개**, 자동 대역폭 검사 **6개** 통과. 실제 다운로드 속도·중단 후 슬롯 반환·동시 전송 제한과 90 Mbps 합성 부하를 검증했습니다. 인증/이름/크기, 원본 바이트·한글 파일명, 강제 다운로드·Range·HEAD, 취소·재전송·소유권, 1시간 만료, 저장 용량, 동시 예약, 연결 끊김 정리를 확인했습니다.
- 기존 동영상 HTTP/속도 검사 11개 통과. API TypeScript 검사 통과.
- 웹: 업로드만으로 채팅 전송하지 않음, 명시적 전송, 미전송 업로드 취소, 자동 다운로드 없음, 클릭 다운로드, 만료 카드 비활성화를 실제 컴포넌트로 검사했습니다. URL 인식 단위 검사와 기존 동영상·툴바 회귀 검사, 웹 빌드도 통과했습니다.
- Windows: Release 빌드와 파일 업로드/URL 인식/다운로드 취소·실패·원본 보존 검사 **24개 통과**. 창을 띄우거나 PC 제어하지 않았습니다. 기본/별도 창의 실제 파일 선택/저장 대화상자 조작 확인은 나중에 사용자와 함께 할 항목입니다.
- 결과: `F:/MycastServer/file-api-checks-final.log`, `file-api-checks.log`, `file-web-checks.log`, `file-toolbar-checks.log`, `file-video-regression.log`, `file-web-build.log`; Windows worktree의 `file-native-checks.log`.
- 카드 미리보기: `F:/MycastServer/file-card-preview.png` (실제 서비스 데이터가 아닌 테스트 파일).

기존 작업 폴더의 미커밋 이미지 캐시/창 수정과 user-bot 브랜치는 건드리지 않았습니다.

자동 대역폭 추가 검증: API 전체 27개 통과 및 TypeScript 검사 통과. Windows 파일 검사 24개 및 Release 빌드 통과, 웹 파일 첨부 headless 검사 통과. 결과: `F:/MycastServer/file-adaptive-all-checks.log`, `file-adaptive-controller-checks.log`, `file-adaptive-web-checks.log`. 이후 중간 구간 유지 보완에 대한 제어기 6개도 재통과했습니다.
