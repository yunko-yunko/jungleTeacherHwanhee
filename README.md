# Jungle Teacher

JavaScript + Electron으로 만든 Windows/macOS용 LoL 정글 동선 앱입니다. 남색·금색의 플랫 UI와 반투명 오버레이를 사용합니다.

**아군·적군 정글을 마름모 미니맵에서 함께 보고, 잡을 수 있는 캠프를 직접 켤 수 있습니다.** ‘동선 추천’을 누르면 미니맵에 금색 경로와 방문 번호를 표시합니다.

## 실행

Node.js 22.12 이상과 npm이 필요합니다. 로컬 LCU/Live Client API에는 개발자 API 키가 필요하지 않습니다.

~~~powershell
cd C:\jgpark\jgTeacherParkHwanHee
npm ci
npm start
~~~

게임 없이 확인하려면 `npm run demo`를 실행하거나 설정에서 체험 모드로 전환합니다. Windows 실행 파일은 `dist/win-unpacked/Jungle Teacher.exe`이며, 설치 파일은 `dist/Jungle Teacher Setup 1.5.0.exe`입니다. macOS에서도 프로젝트 디렉터리에서 같은 npm 명령을 사용합니다.

## 동선 추천 사용 방법

1. 소환사의 협곡 게임에 진입합니다. 진영이 확인되지 않으면 설정에서 직접 선택합니다.
2. **출발 위치**를 누르고 미니맵에서 현재 위치와 가까운 캠프를 고릅니다. 점선 원이 출발점입니다.
3. 잡을 수 있는 캠프를 눌러 켭니다. 단색으로 채운 마커가 켜진 상태이고 빈 마커가 꺼진 상태입니다. 다시 누르면 끌 수 있습니다.
4. **동선 추천**을 누릅니다. 실제 게임 모드에서는 게임 정보를 갱신한 뒤 켜진 캠프로 계산합니다. 금색 화살표는 이동 방향이고 번호는 사냥 순서입니다.
5. 다음 캠프를 처치한 뒤 **처치 완료**를 누릅니다. 출발점을 옮기고 저장된 순서대로 진행합니다. 캠프를 새로 선택했다면 **동선 추천**을 다시 누릅니다.

미니맵은 양 진영 일반 캠프 12곳, 강의 바위 게 2곳, 드래곤 둥지와 상단 둥지를 표시합니다. 상단 둥지의 유충·전령·바론은 게임 시각에 따라 같은 자리에서 교체됩니다. 기본값은 켜진 캠프 전체 방문이며 설정에서 목표 수를 줄일 수 있습니다. 게임 시각·진영·이동 속도는 API에서 읽고, 캠프가 살아 있는지와 현재 위치는 지도에서 직접 표시합니다.

## 계산과 결과 유지

- 앱 시작, 주기적인 API 수신, 화면 갱신, 타이머 만료, 캠프 입력과 설정 변경은 **새 동선을 계산하지 않습니다**.
- 있음으로 직접 기록한 캠프만 새 추천 후보가 됩니다. 미확인·재생성 추정·재생성 대기·최초 생성 전 캠프는 제외합니다. 타이머가 끝났다고 자동으로 ‘있음’ 처리하지 않습니다.
- 켠 캠프는 같은 경기에서 직접 끄거나 처치 완료를 기록할 때까지 유지됩니다. 상단 둥지 몬스터가 바뀌면 새 마커는 꺼진 상태로 시작합니다.
- 이미 요청해 계산한 동선은 **요청 시점의 스냅샷**입니다. 시간이 지났다는 이유만으로 순서나 ETA를 자동 변경하지 않습니다. 화면에 ‘08:14 기준’처럼 계산 시각을 표시합니다.
- 명시적인 캠프 상태·출발 위치·방문 수·진영 변경이나 연결 끊김·경기 변경은 기존 동선을 무효화합니다. 다시 확인하고 추천을 눌러야 합니다.
- 처치 완료는 저장된 첫 캠프만 기록하고 기존 순서의 다음 캠프로 진행합니다. 실제 완료 시각을 기준으로 남은 일정만 다시 배치하며, 새로운 후보를 추가하거나 순서를 탐색하지 않습니다.
- 재생성 타이머는 실제로 처치 완료를 기록했을 때만 시작합니다. 일반적인 ‘없음’ 입력과 구분합니다.
- 이전 경기·이전 추천·오래된 화면 응답과 동시에 들어온 중복 요청을 검증해 다른 캠프를 잘못 기록하는 것을 방지합니다.
- 재생성 대기 중인 캠프는 ‘미확인 → 있음’으로 바꿔 대기 규칙을 우회할 수 없습니다.

추천 결과의 ‘최적’은 **확인한 후보 중 설정한 수만큼 방문할 때, 입력 모델의 이동·사냥 합계 시간이 최소**라는 뜻입니다. 입력값과 현재 위치가 정확하다는 가정이며 실제 경기 전체의 최적 전략을 보장하지 않습니다. 위험도·적 위치·스킬·전투 상황은 비용에 반영하지 않습니다.

## 다익스트라와 위상 정렬

| 사용 위치 | 역할 |
|---|---|
| service/algorithms/graph.js | 무방향 가중치 그래프에서 다익스트라로 출발점·후보 캠프 사이 최단 이동 경로 계산 |
| service/rift-map.js | 양 진영과 강을 연결하는 캠프·경유지·간선 및 상단 둥지 교체 규칙 |
| service/algorithms/route-planner.js | 후보 최대 16개의 부분집합 상태를 Kahn 위상 순서로 평가해 최소 비용 방문 순서 선택 |
| service/algorithms/topological.js | Kahn 위상 정렬, 의존 작업의 시작·완료 시각 계산 |
| service/jungle-tracker.js | 수동 처치 → 재생성 대기의 DAG로 재생성 시각 추정 |
| route-planner.js의 advancePlan | 저장 순서만 진행하고 이동 → 사냥 일정의 위상 관계 계산. 경로 재탐색 없음 |

출발 캠프는 위치의 기준이며, 반드시 첫 사냥 대상으로 고정하지 않습니다. 마지막 캠프에서 출발지로 되돌아오는 비용은 포함하지 않습니다. 자세한 계산식·복잡도·검증은 [ALGORITHMS.md](ALGORITHMS.md)에 정리했습니다.

## 오버레이

게임 시작 시 오버레이를 표시합니다. 상단 빈 공간을 드래그해 이동하며 위치는 다음 실행에 복원됩니다. 기본값은 잠금 해제입니다.

| 기능 | Windows | macOS |
|---|---|---|
| 표시·숨김 | Ctrl + Shift + O | Cmd + Shift + O |
| 클릭 통과 잠금·해제 | Ctrl + Shift + L | Cmd + Shift + L |

잠그면 마우스 입력이 게임으로 통과합니다. 해제는 단축키 또는 메인 창의 자물쇠 버튼을 사용합니다. 단축키가 다른 앱과 충돌하면 화면 버튼을 사용합니다.

게임은 **테두리 없는 창 또는 창 모드**를 권장합니다. 외부 Electron 창을 게임 위에 겹치는 방식이므로 독점 전체 화면 안에 삽입되는 오버레이는 아닙니다. macOS 전체 화면 Space의 동작은 실제 OS·게임 조합에 따라 확인이 필요합니다.

## 데이터와 설정

일반 캠프와 간선은 `service/camps.js`에, 중립 몬스터와 양 진영을 잇는 경유지는 `service/rift-map.js`에 있습니다. 앱은 일반 소환사의 협곡을 기준으로 생성 시각을 추정합니다. [Riot 26.1 패치](https://www.leagueoflegends.com/en-us/news/game-updates/patch-26-1-notes/) · [Riot 25.09 패치](https://www.leagueoflegends.com/en-us/news/game-updates/patch-25-09-notes/)

이동 시간·사냥 시간·지도 좌표는 근사치입니다. 이동 속도 보정은 기본 가중치 × 350 / 현재 이동 속도입니다. 소환사의 협곡(mapNumber 11)에서만 동선을 계산합니다. 현재 패치·모드·챔피언에 맞는 조정이 필요할 수 있습니다.

캠프 관측·추천 결과·동선 설정은 메모리에만 유지합니다. 오버레이 위치만 Electron 사용자 데이터 디렉터리의 overlay-position.json에 저장하며, 모니터가 바뀌면 보이는 화면 안으로 보정합니다.

## 검증과 패키징

~~~sh
npm run check
npm test
npm run smoke
npm run pack
~~~

테스트는 독립적인 완전 탐색 기준과 최적 비용 일치, Kahn 의존 관계, 후보 유무·쿨다운 제외, 요청 시에만 계산, 오래된 요청 차단, 저장된 순서 진행과 통신 취소를 검증합니다.

smoke는 체험 모드에서 양 진영·중립 캠프 마커, 지도 토글, 출발점 선택, 추천 경로와 방문 번호, 처치 완료, 재확인·재요청, 잠금·이동·반투명 UI와 IPC를 확인합니다. 결과와 PNG는 `artifacts/`에 저장합니다. 실제 롤 경기와 macOS 실행은 별도 환경에서 확인해야 합니다.

~~~sh
# Windows
npm run dist:win
# Mac에서 Intel/Apple Silicon DMG 생성
npm run dist:mac
~~~

출력은 dist/입니다. 공개 배포용 Windows 서명과 macOS Developer ID 서명·공증에는 배포자 인증서가 필요합니다. 이 폴더를 저장소 루트로 사용하면 .github/workflows/build.yml이 Windows/macOS 검사·테스트·패키징을 수행합니다.

## 통신과 보안

- service/lcu-client.js: league-connect 인증으로 발견한 로컬 포트만 조회합니다. 라이브러리가 제공한 Riot 인증서를 사용합니다.
- LCU 조회는 /lol-gameflow/v1/gameflow-phase, /lol-summoner/v1/current-summoner, /lol-gameflow/v1/session의 읽기 전용 요청입니다.
- service/live-client.js: 고정 로컬 주소 https://127.0.0.1:2999/liveclientdata/allgamedata 를 약 1초 주기로 조회합니다. 수동 갱신은 진행 중 요청을 공유하거나 즉시 새 GET을 시작합니다. 자체 서명 예외는 이 고정 요청에만 적용합니다.
- 토큰과 인증 포트는 렌더러에 전달하거나 파일에 저장하지 않습니다. 외부 서버로 게임 정보를 전송하지 않습니다.
- renderer는 Node 접근 없이 sandbox + contextIsolation을 사용합니다. 로컬 커스텀 프로토콜, CSP, IPC 발신 프레임·입력 검증을 적용합니다.

LCU는 Riot이 안정성을 보장하는 공식 지원 인터페이스가 아니므로 패치에 따라 변경될 수 있습니다. 다른 사용자에게 배포하기 전에는 Riot Developer Portal에 앱과 사용하는 엔드포인트를 등록하고 현재 정책을 확인해야 합니다. 이 프로젝트는 Riot Games가 제작하거나 보증하는 앱이 아닙니다.

## 참고 문서

- [Riot League Client API](https://developer.riotgames.com/docs/lol#league-client-api)
- [Riot Live Client Data API](https://developer.riotgames.com/docs/lol#live-client-data-api)
- [league-connect](https://github.com/junlarsen/league-connect)
- [Electron BrowserWindow](https://www.electronjs.org/docs/latest/api/browser-window)
- [Electron 보안 지침](https://www.electronjs.org/docs/latest/tutorial/security)
