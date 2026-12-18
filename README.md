# 규천이 동화책방 (StoryBook)

`StoryPPT` 폴더의 PPT(`.pptx`) 문서를 원본 그대로 웹 동화책으로 변환해 감상할 수 있는 정적 웹 프로젝트입니다.

## 주요 기능

- **이야기 선택 화면**: `StoryPPT`에 등록된 동화책을 표지 카드로 모아 보고 선택할 수 있습니다.
- **원본 슬라이드 유지**: PPT 원본을 수정하지 않고 슬라이드 순서와 16:9 비율 그대로 페이지로 사용합니다.
- **종이 책장 넘김 효과**: Canvas 2D 실시간 종이 말림(Page-Curl) 애니메이션과 오른쪽 아래 모서리 미리보기(호버 컬), 은은한 책 넘김 사운드를 지원합니다.
- **간편한 페이지 조작**: 책 화면 **마우스 클릭** 또는 **스페이스바(`Space`)**로 다음 페이지를 넘길 수 있습니다 (`←`/`→` 방향키 지원).
- **마지막 페이지 선택 화면**: 마지막 페이지 다음 화면에서 **다른 이야기 보러가기**와 **다시 보기**를 선택할 수 있습니다.

## 새 동화책 추가 방법

1. `StoryPPT/` 폴더에 새 `.pptx` 파일을 추가합니다.
2. 아래 명령으로 웹 동화책 리소스와 목록(`stories/manifest.json`, `stories/manifest.js`)을 갱신합니다.
   ```bash
   python scripts/build_storybook.py
   ```
3. 변경 사항을 커밋하고 GitHub에 푸시하면 Vercel에 자동 반영됩니다.
   ```bash
   git add .
   git commit -m "Add new storybook"
   git push
   ```

## 로컬 미리보기

- `index.html`을 브라우저에서 바로 열거나, 로컬 서버로 실행합니다.
  ```bash
  python -m http.server 8000
  ```

## Vercel 배포

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fee2ssam%2FStoryBook)

1. [Vercel](https://vercel.com/new)에서 `ee2ssam/StoryBook` 저장소를 Import 합니다.
2. `vercel.json`과 `.vercelignore`가 이미 설정되어 있으므로 별도 빌드 설정 없이 **Deploy** 버튼을 누르면 바로 배포됩니다.
   - `StoryPPT/`, `scripts/`, `.agents/`는 `.vercelignore`로 제외되어 웹 실행에 필요한 정적 파일(`index.html`, `styles.css`, `app.js`, `stories/`)만 가볍게 배포됩니다.
