# HWP Hands

[English](README.md)

Obsidian 데스크톱에서 한글 HWP·HWPX 문서를 열고 편집합니다. 문서 해석·조판·저장은 함께 들어 있는 RHWP WebAssembly 엔진이 내 컴퓨터에서 처리하며, 문서가 밖으로 나가지 않습니다.

## 기능

- 파일 탐색기나 링크로 `.hwp`·`.hwpx` 파일을 열고, 쪽 위의 본문·표 셀·누름틀을 눌러 바로 입력합니다.
- 문단·글자 서식 편집, 표 삽입, 찾기·바꾸기, 여러 문단·구역·셀 블록에 걸친 범위 서식을 지원합니다.
- 명령 팔레트에서 새 HWPX 문서를 만듭니다.
- 링크로 쪽이나 문단을 가리킬 수 있습니다. `[[계획.hwpx#page=3]]`은 3쪽으로, `[요약](계획.hwp#요약)`은 그 텍스트가 있는 첫 문단으로 이동합니다.
- `![[계획.hwpx]]`, `![[계획.hwpx#page=3]]` 같은 임베드는 한 쪽을 정화된 읽기 전용 미리보기로 보여 주고, 편집기로 여는 버튼을 둡니다.
- `.hwp`·`.hwpx`로 다른 이름 저장. 다시 읽어 검사했을 때 내용·서식·자원이 빠지면 사본 생성을 거절하고 원본은 그대로 둡니다.
- 안전장치: 저장 전마다 원본을 백업하고(문서별 최근 3개 보관), 저장하지 않은 편집은 기록해 두었다가 재시작 뒤 복구하며, 열린 파일을 외부 프로그램이 바꿔도 저장하지 않은 편집을 덮어쓰지 않습니다.
- 선택 기능 검색 인덱스: 본문·중첩 표 셀·누름틀·글상자·머리말/꼬리말·각주/미주를 담은 Markdown 투영(`.index.md`)을 저장 뒤 다시 만듭니다. 인덱스를 고쳐도 HWP/HWPX 원본은 바뀌지 않습니다.
- 다른 플러그인용 API(아래).

## 설치

커뮤니티 플러그인에서 **HWP Hands**를 설치합니다. 수동 설치는 릴리스의 `main.js`, `manifest.json`, `styles.css`를 `.obsidian/plugins/hwp-hands/`에 복사한 뒤 플러그인을 켭니다.

## 사용법

HWP나 HWPX 파일을 엽니다. 쪽을 눌러 입력하면 문서 모델에 바로 반영됩니다. 저장 버튼이나 `Ctrl+S`로 저장합니다.

편집기의 **검토** 메뉴, 명령 팔레트 또는 파일 메뉴에서 **조판 점검**과 **견본과 대조…**를 실행합니다. HWP/HWPX 파일 두 개를 선택하면 **견본과 대조**에서 방향을 확인하고 서로 바꿀 수 있습니다. 오른쪽 점검 보기에서 행을 눌러 문서 위치로 이동하거나 결과를 Markdown으로 복사할 수 있습니다.

명령(명령 팔레트): HWP/HWPX 문서 열기, 새 HWPX 문서 만들기, 현재 한글 문서 저장, Markdown 인덱스 생성, 미적용 입력 복구, 현재 HWP 엔진 작업 취소, HWP Hands 보관 파일 정리.

설정: HWP/HWPX 기본 열기(다른 플러그인이 이 파일을 열게 하려면 끔), 편집 화면 도구 표시, 입력 미리보기, 저장 전 원본 백업, 검색 인덱스 자동 생성, 문서 최대 크기, 문서 전체 AI 비공개, AI 에이전트 도구 두 가지. Verbex 같은 호스트 플러그인에는 기본으로 읽기 도구만 노출됩니다. 편집하려면 **AI 에이전트 편집 도구 허용**(호스트의 승인 절차로 저장까지 하려면 **AI 에이전트 저장 도구 허용**)을 켜고 플러그인을 다시 불러온 뒤 호스트에서 다시 승인합니다.

## 다른 플러그인용 API

```ts
const api = app.plugins.plugins['hwp-hands']?.api;
if (api?.version === 1) {
  const lease = await api.documents.acquire('문서/보고서.hwpx');
  try {
    const tree = await api.query.tree('문서/보고서.hwpx');
    const receipt = await api.edit.transaction('문서/보고서.hwpx', [
      { type: 'replaceText', query: '검토 예정', replacement: '검토 완료' },
    ], { expectedRevision: tree.state.revision });
    await api.documents.save('문서/보고서.hwpx', { expectedRevision: receipt.revision });
  } finally {
    await lease.release();
  }
}
```

API는 편집기와 같은 문서 세션을 쓰므로 사람과 다른 플러그인이 같은 상태를 봅니다. 쓰기는 기대하는 revision을 밝혀야 하며, 오래된 revision이면 더 새로운 편집을 덮어쓰지 않고 거절합니다.

## AI 에이전트용 도구

Obsidian에서 AI 에이전트를 쓰지 않는다면 이 부분은 건너뛰어도 됩니다.

플러그인 인스턴스에 agentinterop v1 provider가 있어, 호환되는 에이전트 호스트가 도구 정의를 읽고 호출할 수 있습니다(호스트에서 사용자가 승인해야 모델에 보입니다). `read_document`, `find_text` 같은 읽기 도구는 기본으로 제공됩니다. `edit_paragraphs`, `update_table`, `fill_fields` 같은 편집 도구와 `save_document` 저장 도구는 위 설정의 두 스위치를 켠 뒤에만 제공됩니다. 편집은 열려 있는 문서 세션에 적용되고, 파일은 저장 도구가 호스트의 승인 절차를 거쳐야만 씁니다.

편집 계획을 지원하는 호스트(Verbex 0.7.0 이상)는 `plan_edits`로 여러 편집을 한 계획으로 보낼 수 있습니다. HWP Hands가 먼저 편집마다 무엇이 바뀌는지 알리고, 호스트가 계획 전체를 승인받은 뒤, HWP Hands가 모두 적용하거나 하나도 적용하지 않습니다. `layout_facts`는 쪽 사용량, 문서에 찍히는 쪽 번호, 목차 항목을 알려 줍니다.

agentinterop v1 provider는 AI 에이전트 기능을 수행하는 다른 옵시디언 플러그인에서 MCP-like API를 제공하는 개발자 자체 규약으로, 공인된 표준은 아닙니다. 특정 에이전트 호스트를 몰라도, 에이전트를 실행하는 플러그인이 다른 플러그인의 도구를 찾아 쓸 수 있게 하려는 것입니다.

이 규약의 장점:

- **플러그인끼리 묶이지 않습니다.** provider는 플러그인 인스턴스에 놓인 평범한 객체입니다. 이 플러그인은 어떤 에이전트 플러그인도 가져다 쓰거나 의존하지 않으며, 에이전트 플러그인이 없어도 똑같이 동작합니다.
- **모든 처리가 내 컴퓨터 안에서 끝납니다.** 도구 호출은 Obsidian 안의 함수 호출입니다. 따로 띄울 서버도, 열어 둘 포트도, 네트워크 요청도 없습니다.
- **사용자가 결정합니다.** 호스트는 사용자가 승인한 플러그인의 도구만 모델에게 보여 줍니다. 도구마다 효과(이 플러그인은 `read`·`edit`·`commit`)를 밝히므로, 호스트는 읽기만 하는 호출, 열린 문서를 고치는 호출, 파일을 저장하는 호출을 구분합니다.
- **모델이 보는 도구 목록이 짧습니다.** 키워드와 그룹 덕분에 호스트가 요청과 관련 있는 도구만 내놓을 수 있습니다.

현재 agentinterop v1을 구현한 에이전트 호스트는 **Verbex**뿐입니다: [EverydayMind/obsidian-verbex](https://github.com/EverydayMind/obsidian-verbex).

## 한계

- 데스크톱 전용입니다.
- HWP/HWPX의 모든 기능을 편집할 수는 없고, 일부는 보존만 합니다. 저장할 때 나오는 경고를 확인하고 중요한 문서는 백업해 두세요.
- 쪽 모양은 컴퓨터에 설치된 글꼴에 따라 달라집니다.

## 공개 사항

- **파일:** Vault에서 연 HWP/HWPX 문서를 읽고 쓰며, 검색 인덱스를 켜면 `.index.md` 파일을 씁니다. 백업, 복구 기록, 저장하지 않은 입력 초안은 플러그인 폴더에 둡니다.
- **네트워크:** 쓰지 않습니다. 네트워크 요청을 하지 않고 원격 코드를 내려받거나 실행하지 않습니다.
- **내장 엔진:** `main.js`에 RHWP WebAssembly 엔진과 워커가 들어 있습니다. 엔진은 RHWP 0.9.2에 로컬 패치를 더해 빌드했으며, 출처·패치·빌드 방법은 [vendor/rhwp-core/UPSTREAM.md](vendor/rhwp-core/UPSTREAM.md)에 있습니다. 엔진을 시작하기 전에 SHA-256을 확인합니다.

## 라이선스

MIT. [LICENSE](LICENSE)를 보세요. 제3자 라이선스는 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)와 `main.js` 앞부분에 있습니다.

---

이 플러그인과 함께 동작하는 Obsidian용 AI 에이전트 플러그인 **Verbex**는 [EverydayMind/obsidian-verbex](https://github.com/EverydayMind/obsidian-verbex)에 있습니다.
