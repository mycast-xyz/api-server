# 빌드 없는 서비스 복구

Jenkins 작업 이름: `vega-services-restart`

`매개변수와 함께 빌드`에서 기본값 그대로 실행하면 다음 순서로 복구합니다.

1. MySQL 시작(이미 실행 중이면 유지), mysqladmin 응답 확인
2. login → api → main-chat → checker → iruda-bot → static-iruda

PM2에서 이미 online인 앱은 유지합니다. `shop`, `stream-assist`는 기본 대상에서 제외합니다. 필요할 때 SERVICE에서 개별 선택하거나 all을 선택하세요. 개별 앱 복구도 MySQL을 먼저 확인합니다.

- ACTION=RESTORE_STOPPED: 중단된 앱만 복구(기본값).
- ACTION=RESTART_SELECTED: 선택한 앱을 강제 재시작. 채팅 등 접속이 끊길 수 있습니다. MySQL 자체는 재시작하지 않습니다.
- ACTION=STATUS: MySQL 응답과 선택한 PM2 앱 상태 조회. 앱 시작/재시작 없음. PM2 조회 과정에서 PM2 관리 데몬은 초기화될 수 있습니다.
- SERVICE=mysql: MySQL만 시작·확인.

Jenkins 화면 용어는 '빌드'이지만, 이 작업은 소스 컴파일·npm 설치·기존 배포 디렉터리 Git 갱신·DB 마이그레이션을 하지 않습니다. 전용 작업 디렉터리에서 Git main의 운영 스크립트만 가져오고, 각 기존 작업의 배포 파일과 .env를 그대로 사용합니다.

실행에는 Jenkins의 기존 `sudo pm2` 및 `sudo service mysql start` 권한이 필요합니다. 비대화형 sudo 권한이 없으면 실패하며, 권한 설정을 임의로 변경하지 않습니다. 패키지는 Node 기본 모듈만 사용합니다.

배포 파일/.env 누락, 다른 경로의 동일 PM2 이름, 중복 PM2 이름, MySQL 응답 실패는 중단 사유입니다. 시작 후 8초간 PM2 상태/재시작 횟수를 확인합니다. 이는 프로세스 안정성 확인이며 전체 기능 검사를 대신하지 않습니다. 실패 시 먼저 복구된 서비스는 그대로 두며 다음 서비스를 진행하지 않습니다.

Apache·Redis·Docker 및 방송 중계 프로세스는 이 작업에서 변경하지 않습니다. 기존 PM2 부팅 서비스 실패 원인을 수정하거나 자동 부팅을 설정하는 작업과도 별개입니다. 복구와 기존 배포 작업을 동시에 실행하지 마세요.

설정 원본: `jenkins/services-restart.config.xml`. 기존 Jenkins 작업은 변경하지 않습니다.

검사: `node --test tests/restart-services.test.mjs` (가짜 실행기로 검사하므로 실제 서비스 변경 없음).
