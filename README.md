# 와인 수첩

보유 와인(셀러)과 음용 적기, 시음 노트, 취향 분석, 위시리스트를 모은 개인 와인 기록 사이트입니다.
Cloudflare Workers(정적 파일 + `worker.js` API)와 Workers KV로 동작합니다.

- 읽기: 누구나. 구입가·구입처·구입일·보관 위치는 공개 화면에서 숨깁니다.
- 쓰기: 화면 오른쪽 위 '편집'에서 비밀번호(Worker 시크릿 `EDIT_PASSWORD`)를 넣으면 추가·수정·삭제할 수 있습니다.

## 설정
- `wrangler.jsonc`의 `kv_namespaces`에 KV 네임스페이스 ID를 넣습니다(바인딩 이름 `WINE`).
- Cloudflare 대시보드 > Worker > Settings > Variables and Secrets 에서 `EDIT_PASSWORD`를 Secret으로 추가합니다.

## API
- `GET /api/data` 전체 기록(비밀번호가 맞으면 비공개 항목 포함)
- `POST /api/item` `{kind:"cellar"|"notes"|"wish", id?, item, also?}` 추가·수정(인증 필요)
- `DELETE /api/item` `{kind, id}` 삭제(인증 필요)
- `POST /api/photo` 이미지 본문 → `{id}`, `GET /photo/<id>` 사진
- 인증: `Authorization: Bearer <EDIT_PASSWORD>`

## 데이터 형식
- cellar: name, producer, vintage, style(red|white|rose|sparkling|sweet|fortified|orange), grape, country, region, qty, price, shop, buyDate, drinkFrom, drinkTo, location, memo, photo
- notes: name, producer, vintage, style, grape, country, region, date, score(10점), place, price, pairing, nose, palate, memo, again(bool), photo, cellarId
- wish: name, vintage, style, target, seenPrice, seenAt, link, memo
