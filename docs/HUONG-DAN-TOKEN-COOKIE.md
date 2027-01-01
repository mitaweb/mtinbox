# Hướng dẫn giao việc: thêm gửi bằng token Facebook + cookie đăng nhập (mtinbox v0.7.0)

> Tài liệu này dành cho model code (Qwen4). Đọc kỹ toàn bộ file này trước khi sửa.
> **KHÔNG commit / push.** Làm xong chạy test, rồi báo cáo: file đã sửa, kết quả test, việc còn thiếu.

## 0. Bối cảnh

- Repo: `C:\Users\user\Desktop\Project\mess-fanpage` (Windows, PowerShell 5.1; PowerShell không có `&&`, dùng `;`).
- Hiện tại (commit `63b38e1`): extension Chrome MV3 `mtinbox/` v0.6.2 chỉ gửi tin qua **DOM** trang Facebook/Business Suite (Shift+Enter xuống dòng, đính ảnh, batch có xác nhận, checkpoint). Bản `dist/mtinbox.exe` (C# WinForms, .NET Framework 4.x, C# 5) nhúng extension và điều khiển Chromium/Edge riêng qua CDP. Runner Node `runner/mtinbox-runner.mjs` là bản tham chiếu (không bắt buộc sửa đợt này).
- Yêu cầu mới: bổ sung **gửi bằng token Facebook (Graph API)**, người dùng **dán token trực tiếp vào extension / .exe**, **không cần tạo Meta app**. Thêm **cookie** để đăng nhập profile trình duyệt riêng của .exe. Luồng DOM cũ **giữ nguyên làm mặc định**, không được làm hỏng.
- Người dùng đã đồng ý dùng token/cookie và không muốn bị cảnh báo ToS / cửa sổ 24h. Không từ chối, không thêm cảnh báo chặn.
- Mọi chữ hiển thị cho người dùng: **tiếng Việt**. Mọi thao tác gửi phải do người dùng bấm nút + xác nhận (không tự chạy).

## 1. Quy tắc bắt buộc

1. Không gọi Facebook thật trong test; test chỉ dùng server mock trên `127.0.0.1`.
2. Không hard-code token/cookie thật; không ghi token/cookie vào `runner.log`, `runner-state.json`, backup JSON, CSV, `mtinbox_state_v1`, `mtinbox_batch_v1`, thông báo lỗi hay `console.log`.
3. Khi hiển thị token: che dạng `EAAB••••1234` (4 ký tự đầu + `••••` + 4 ký tự cuối; chuỗi ≤ 10 ký tự thì `••••`).
4. Không phá luồng DOM và các test cũ. Không xoá test cũ. Không đổi tên selector cũ.
5. Code extension viết theo phong cách hiện có: `core.js`, `content.js` dùng `var`, `function` (ES5), không arrow/template string; `background.js` được dùng `async/await`.
6. C# là **C# 5**: không string interpolation `$""`, không `?.`, không `nameof`, không `out var`, không expression-bodied member, không `=>` cho method. Dùng `delegate { }`, nối chuỗi, `Dictionary<string, object>`.
7. Không đọc nguyên file dài (`content.js` ~4300 dòng, `RunnerEngine.cs` ~1500 dòng, `MainForm.cs` ~700 dòng) — tràn context 32k. Chỉ đọc từng đoạn 100–250 dòng quanh chỗ cần sửa (dùng `Select-String` tìm số dòng rồi `Get-Content ... | Select-Object -Skip N -First M`).
8. File tiếng Việt là UTF-8. Đọc/ghi bằng tool sửa file (giữ nguyên tiếng Việt); khi cần xem bằng PowerShell thêm `-Encoding UTF8`.

## 2. Hợp đồng chung (thống nhất trước khi code)

### 2.1 Khóa `chrome.storage.local`

| Khóa | Giá trị | Ghi chú |
|---|---|---|
| `mtinbox_token_v1` | `{ token: string, pageId: string, savedAt: number }` | Chỉ lưu token + Page ID (tuỳ chọn). Không đưa vào backup/CSV/log. |
| `mtinbox_token_batch_v1` | `{ pendingIds: string[], planned: number, sent: number, startedAt: number }` | Checkpoint lượt gửi token. Chỉ chứa id khách. Xoá khi xong/lượt mới. |
| `mtinbox_graph_base_v1` | string, mặc định `https://graph.facebook.com/v21.0` | Chỉ dùng cho test/runner; background đọc mỗi lần gọi. Không có UI. |

`mtinbox_state_v1`, `mtinbox_attachments_v1`, `mtinbox_batch_v1` giữ nguyên. Khách có thêm trường `psid` (chuỗi số 5–20 chữ số) — trường tuỳ chọn, chỉ có khi nhập backup JSON hoặc dữ liệu cũ đã có.

### 2.2 Selector UI mới trong panel (BẮT BUỘC đúng tên — test và .exe dựa vào)

Thêm một section `#mt-token-box` trong tab Soạn tin, đặt **ngay sau** `batchBoxHtml()` (trước `#mt-event`):

- `#mt-token-input` — `<input type="password">` token (giá trị lấy từ biến bộ nhớ `tokenCreds`, không để trống nếu đã lưu).
- `#mt-page-id-input` — `<input type="text">`, placeholder `Page ID (tuỳ chọn — trống = lấy từ token)`.
- `#mt-token-toggle` (`data-action="token-toggle"`, type button) — chữ `Hiện` / `Ẩn` để đổi `type` của input token.
- `#mt-token-save` (`data-action="token-save"`) — `Lưu token`.
- `#mt-token-check` (`data-action="token-check"`) — `Kiểm tra token`.
- `#mt-token-clear` (`data-action="token-clear"`) — `Xoá token`.
- `#mt-token-status` — trạng thái token: `Chưa lưu token.` / `Đã lưu token (EAAB••••1234).` / `Token hợp lệ: <tên> (ID <id>).` / lỗi.
- `#mt-token-batch-start` (`data-action="token-batch-start"`, `data-action` đặt trên nút bấm) — nhãn `Gửi bằng token N khách` hoặc `Tiếp tục gửi token N khách` khi có checkpoint. Ẩn/đổi thành nút Dừng khi đang chạy.
- `#mt-token-batch-stop` (`data-action="token-batch-stop"`) — `Dừng gửi token` (chỉ có khi đang chạy).
- `#mt-token-batch-new` (`data-action="token-batch-new"`) — `Bắt đầu lượt mới` (chỉ có khi có checkpoint và không đang chạy).
- `#mt-token-batch-status` — trạng thái/kế hoạch/cảnh báo của lượt gửi token.

Nút `#mt-token-batch-start` **disabled** khi: `ui.busy` (kể cả batch DOM đang chạy), không có token, không có khách đủ điều kiện, đang có >1 ảnh đính kèm, hoặc template rỗng + không có ảnh. Token dùng chung `#mt-batch-delay`, `#mt-batch-max`, `state.batchDelaySec`, `state.batchMax` với batch DOM (đọc qua `batchDelayMs()`, `batchMaxCount()`).

Test/runner cần `.click()` được nút start kể cả khi panel vừa render lúc chưa có token trong bộ nhớ → content phải nghe `chrome.storage.onChanged`: khi `mtinbox_token_v1` hoặc `mtinbox_token_batch_v1` đổi (do .exe ghi), cập nhật `tokenCreds`/checkpoint rồi `renderView()` (không đụng state khách).

### 2.3 Graph API (gọi trong `background.js` bằng `fetch`, không gọi từ content script)

- `base` = `mtinbox_graph_base_v1` (đọc từ storage, rỗng thì `https://graph.facebook.com/v21.0`).
- `target` = `pageId` nếu có, không thì `me`.
- Header xác thực: `Authorization: Bearer <token>` (không nhét token vào URL).
- Kiểm tra token: `GET {base}/me?fields=id,name`.
- Upload ảnh (nếu có): `POST {base}/{target}/message_attachments`, `FormData` với field `filedata` = File/Blob ảnh; đọc `attachment_id` từ JSON trả về. Upload lỗi → **không gửi tin**.
- Gửi tin: `POST {base}/{target}/messages`, `Content-Type: application/x-www-form-urlencoded`, các field:
  - `recipient` = `{"id":"<psid>"}`
  - `messaging_type` = `UPDATE`
  - `message` = JSON: `{ "text": "<text>" }`, hoặc `{ "attachment": { "type": "image", "payload": { "attachment_id": "<id>" } } }`, hoặc có cả `text` và `attachment` khi vừa có chữ vừa có 1 ảnh.
- Thành công: HTTP 2xx và JSON có `message_id` (thiếu `message_id` coi như lỗi).
- Lỗi: HTTP ≥ 400 hoặc JSON có `error` → trả `{ ok:false, error:{ code:<number>, subcode:<number>, message:<string> } }`. Lỗi mạng → `code: 0`.
- Timeout: dùng `AbortController`, 30 giây cho gửi / 60 giây cho upload.

## 3. Việc cần làm — Extension

### 3.1 `mtinbox/manifest.json`

- `version`: `0.7.0`.
- Thêm `"https://graph.facebook.com/*"` vào `host_permissions`. Không thêm permission nào khác.

### 3.2 `mtinbox/src/core.js` + `tests/core.test.cjs`

Thêm các hàm thuần (ES5) và export trong object `return { ... }` cuối file:

- `cleanPsid(v)`: trim chuỗi; chỉ nhận `/^\d{5,20}$/`; còn lại trả `''`.
- `tokenMask(token)`: như mục 1.3.
- `buildTokenMessagePayload(opts)`: `opts = { psid, text, attachmentId }`.
  - `psid` không hợp lệ, hoặc `text` rỗng và không có `attachmentId` → trả `null`.
  - Trả `{ recipient: JSON.stringify({id: psid}), messaging_type: 'UPDATE', message: JSON.stringify(msg) }`, trong đó `msg.text` giữ nguyên `\n` (không cắt/cắt khoảng trắng bên trong), `msg.attachment = { type:'image', payload:{ attachment_id: attachmentId } }` nếu có `attachmentId`.
- `tokenErrorInfo(err)`: `err = { code, message }`, trả `{ stop: boolean, text: string }`:
  - `code` 190 hoặc 102 → `{ stop:true, text:'Token không hợp lệ hoặc đã hết hạn. Hãy dán token mới rồi thử lại.' }`
  - `code` 4, 17, 32, 613, 80001, 80004 → `{ stop:true, text:'Facebook giới hạn tần suất gửi (mã ' + code + '). Dừng để tránh bị khoá, thử lại sau.' }`
  - `code` 0 → `{ stop:true, text:'Không kết nối được tới Facebook (lỗi mạng). Kiểm tra mạng rồi thử lại.' }`
  - còn lại → `{ stop:false, text:'Không gửi được cho khách này (mã ' + code + '): ' + (message || 'lỗi không rõ') }`
- Cập nhật `cleanCustomer(c)`: thêm `psid: cleanPsid(c.psid)` (giữ nguyên mọi trường khác). Nhờ vậy backup/import/export tự có `psid`, còn token thì không bao giờ nằm trong backup vì `buildBackup` chỉ lấy các trường nó khai báo.

Thêm test vào `tests/core.test.cjs` (không xoá test cũ): `cleanPsid`, `tokenMask`, `buildTokenMessagePayload` (có text nhiều dòng giữ `\n`, có ảnh, cả hai, rỗng → null), `tokenErrorInfo` (190, 613, 0, 551), `cleanCustomer` giữ `psid`, `buildBackup` có `psid` và không có `token`.

### 3.3 `mtinbox/src/background.js`

Thêm vào listener `chrome.runtime.onMessage` hiện có (giữ nguyên `MTINBOX_RUNNER_WAKE` và `mtInboxActionClick`):

- `MTINBOX_TOKEN_CHECK` (`{ token, pageId }`) → trả `{ ok:true, id, name }` hoặc `{ ok:false, error:{ code, message } }`.
- `MTINBOX_TOKEN_SEND` (`{ token, pageId, psid, text, image }` với `image` là `null` hoặc `{ dataUrl, name, type }`) → trả `{ ok:true, messageId, attachmentSent }` hoặc `{ ok:false, stage:'upload'|'send', error }`.
  - Trong `MTINBOX_TOKEN_SEND`: nếu `image` có → dataUrl → `Blob`/`File` → `FormData('filedata', ...)` upload trước; lỗi upload trả `stage:'upload'`; sau đó mới gửi tin. `attachmentSent = !!attachmentId`.
- Dùng `sendResponse` + `return true` (bất đồng bộ) hoặc `async` listener trả Promise; chú ý MV3: xử lý cả hai chiều.
- Đọc `base` từ `chrome.storage.local.get('mtinbox_graph_base_v1')` mỗi lần gọi.

### 3.4 `mtinbox/src/content.js`

Thêm biến module:
- `TOKEN_KEY = 'mtinbox_token_v1'`, `TOKEN_BATCH_KEY = 'mtinbox_token_batch_v1'`.
- `tokenCreds = { token:'', pageId:'' }`, `tokenUi = { status:'', checking:false }`, `tokenBatchRun = null`, `tokenSaveTimer = null`.

Hàm cần viết (đặt gần khu vực batch, tránh trùng tên hiện có — tìm bằng `Select-String` trước):
- `loadTokenCreds()` (Promise): đọc `TOKEN_KEY`, gán `tokenCreds`, gọi `renderView()` nếu đang mở panel. Gọi 1 lần lúc khởi động panel (sau `loadState`).
- `saveTokenCreds()`: lưu `{ token, pageId, savedAt: Date.now() }` vào `chrome.storage.local` (debounce nhẹ khi gõ; nút Lưu gọi thẳng).
- `tokenEligible()`: khách `status === 'pending'` và `Core.cleanPsid(c.psid)` khác rỗng.
- `tokenCheckpoint()` / `saveTokenCheckpoint(cp)` / `clearTokenCheckpoint()`: đọc/ghi/xoá `TOKEN_BATCH_KEY`. Khi đọc, lọc `pendingIds` theo khách còn pending + có `psid`.
- `tokenBoxHtml()`: render đúng section `#mt-token-box` + selector ở mục 2.2. Ghi chú ngắn trong box:
  - Có token: `Token đã lưu (EAAB••••1234).`
  - Chưa có: `Dán token Facebook (Page access token) để gửi bằng Graph API, không cần tạo Meta app. Token chỉ lưu trên máy này.`
  - `state.attachments.length > 1`: `Gửi bằng token chỉ hỗ trợ tối đa 1 ảnh mỗi tin (đang có N ảnh) — bỏ bớt ảnh hoặc dùng “Tự động gửi lần lượt” qua trang.`
  - `tokenEligible().length === 0`: `Không có khách nào có PSID. Nhập backup JSON có trường "psid" (ID số của khách) để gửi bằng token.`
  - Nhãn nút: `tokenBatchActive()` → nút Dừng; có checkpoint → `Tiếp tục gửi token N khách` + nút `Bắt đầu lượt mới`; không → `Gửi bằng token N khách`.
- Thêm `batchBoxHtml()`/`renderCompose()`: chèn `tokenBoxHtml()` ngay sau `batchBoxHtml()`.
- `onClick` thêm nhánh cho các `data-action`: `token-toggle`, `token-save`, `token-check`, `token-clear`, `token-batch-start`, `token-batch-stop`, `token-batch-new`.
- `onInput` thêm: gõ trong `#mt-token-input` / `#mt-page-id-input` → cập nhật `tokenCreds` + `saveTokenCreds()` (không render lại view khi đang gõ để khỏi mất focus).
- `setEvent`/toast dùng như hiện có.

Luồng từng action:
- **Lưu token**: `tokenCreds.token = input.value.trim()`, `pageId = pageIdInput.value.trim()`; lưu; `tokenUi.status = tokenCreds.token ? 'Đã lưu token (' + Core.tokenMask(token) + ').' : 'Chưa lưu token.'`; `renderView()`.
- **Kiểm tra token**: đọc token từ input (nếu có) hoặc `tokenCreds.token`; chưa có → báo lỗi; gửi `MTINBOX_TOKEN_CHECK`; thành công → `Token hợp lệ: <name> (ID <id>).` (lưu luôn token vừa nhập nếu khác); lỗi → `Core.tokenErrorInfo(error).text`; `renderView()`.
- **Xoá token**: xoá `TOKEN_KEY`, `tokenCreds = {token:'',pageId:''}`, xoá luôn checkpoint token; `tokenUi.status = 'Chưa lưu token.'`; `renderView()`.
- **Bắt đầu gửi token** (async, đặt trong try/catch/finally):
  1. Nếu `ui.busy` → không làm gì. Đọc lại `TOKEN_KEY` từ storage (để .exe ghi vào là dùng ngay) → `tokenCreds`; không có token → toast + `#mt-token-status` lỗi, return.
  2. Đọc delay/max từ `batchDelayMs()`/`batchMaxCount()` (đã clamp sẵn; max 0 = tất cả).
  3. Ảnh: `state.attachments.length > 1` → toast lỗi, return. `img = state.attachments[0] || null`.
  4. Kế hoạch: nếu có checkpoint hợp lệ → `plannedIds = checkpoint.pendingIds` (lọc theo khách còn pending + có psid), `planned = checkpoint.planned`; nếu không → lấy `tokenEligible()` theo thứ tự `state.customers`, cắt theo max (0 = tất cả); không có khách → toast + return. `planned = plannedIds.length`.
  5. Kiểm tra trước: mỗi khách trong kế hoạch phải có text (render `Core.renderTemplate(state.template || '', { fullName: customerDisplayName(c, idx) })`) hoặc ảnh; nếu có khách không có cả hai → toast lỗi, return.
  6. `window.confirm('Gửi bằng token cho ' + planned + ' khách...\\n- Nghỉ giữa mỗi tin: ' + sec + ' giây\\n- Tối đa mỗi lượt: ' + ... + '\\nToken sẽ gọi Graph API trực tiếp...')` — bắt buộc có cụm `Gửi bằng token` hoặc `Tiếp tục gửi token` để .exe tự chấp nhận hộp thoại. Người dùng huỷ → return, không đổi gì.
  7. `ui.busy = true`; `tokenBatchRun = { cancelled:false, planned:planned, plannedIds:plannedIds.slice(), sent:0, done:0 }`; lưu checkpoint ban đầu `{pendingIds: plannedIds, planned: planned, sent: 0, startedAt: Date.now()}`; `setEvent('info', 'Đang gửi bằng token...')`; `renderView()`.
  8. Vòng lặp từng id trong `plannedIds` (mỗi vòng kiểm tra `tokenBatchRun.cancelled` và còn trong `plannedIds`):
     - Tìm khách trong `state.customers`; nếu không còn pending/psid → bỏ qua (cập nhật checkpoint).
     - `text = Core.renderTemplate(state.template || '', { fullName: customerDisplayName(c, idx) })`; `image = state.attachments[0] ? { dataUrl, name, type } : null`.
     - Gọi `MTINBOX_TOKEN_SEND` với `{ token: tokenCreds.token, pageId: tokenCreds.pageId, psid: c.psid, text: text, image: image }`.
     - **Thành công** (`res.ok && res.messageId`): `c.status = 'sent'; c.sentAt = Date.now();`; xoá id khỏi checkpoint; `sent++`; lưu state (`persistNow()` + `saveState()` nếu có); `setEvent('sent', 'Đã gửi bằng token cho ' + displayName + ' lúc ' + Core.formatClock(now) + '.')`; `renderView()`.
     - **Thất bại**: `info = Core.tokenErrorInfo(res.error || {})`.
       - Nếu `info.stop` (token/rate-limit/mạng): **không** đánh dấu khách; dừng batch, giữ checkpoint; `setEvent('warn', 'Đã dừng tự động gửi (token): ' + info.text)`.
       - Nếu `!info.stop` (lỗi riêng khách, kể cả `stage === 'upload'`): `c.status = 'error'; c.updatedAt = Date.now();` xoá id khỏi checkpoint; lưu state; dừng batch; `setEvent('warn', 'Đã dừng tự động gửi (token): ' + info.text + ' Khách "' + displayName + '" được đánh dấu Lỗi, không tự gửi lại.')`.
       - Thoát vòng lặp.
     - Sau mỗi khách thành công: nếu còn khách kế tiếp thì `await sleep(batchDelayMs())`, chia nhỏ 200ms để dừng ngay khi `cancelled`; cập nhật `#mt-token-batch-status` mỗi giây kiểu `Đang gửi bằng token: X/Y khách, nghỉ Ns...`.
  9. Kết thúc:
     - Nếu bị người dùng bấm Dừng (`cancelled`): giữ checkpoint phần còn lại; `setEvent('info', 'Đã dừng tự động gửi (token): đã gửi ' + run.sent + '/' + run.planned + ' khách, còn ' + remain + ' khách — bấm “Tiếp tục gửi token” để làm tiếp.')`.
     - Nếu xong hết: xoá checkpoint; `setEvent('sent', 'Đã gửi tự động xong ' + run.sent + '/' + run.planned + ' khách bằng token.')`.
     - Nếu dừng do lỗi: đã setEvent ở trên (nhớ giữ checkpoint phần còn lại, gồm cả khách lỗi? KHÔNG: khách lỗi đã bị đánh dấu `error` nên bị lọc khỏi checkpoint).
     - `finally`: `ui.busy = false; tokenBatchRun = null; renderView();`.
- **Dừng**: `if (tokenBatchRun) { tokenBatchRun.cancelled = true; tokenUi.status = 'Đang dừng sau khách hiện tại...'; renderView(); }` (nếu đang chờ `MTINBOX_TOKEN_SEND` thì chờ request hiện tại trả về mới dừng — không gửi thêm khách).
- **Bắt đầu lượt mới**: xoá `TOKEN_BATCH_KEY`; `renderView()`.
- Trong lúc token batch chạy: `#mt-token-batch-stop` hiện thay nút start; các nút DOM batch tự bị khoá qua `ui.busy` (kiểm tra `batchActive`/`batchStartLabel` đã tôn trọng `ui.busy` chưa — nếu chưa thì thêm). Token batch và batch DOM không được chạy song song.
- Đảm bảo `renderView()` gọi lại vẫn đọc đúng `tokenCreds` (không reset input token/pageId về rỗng); input token dùng `value="' + esc(tokenCreds.token) + '"'`.

## 4. Việc cần làm — `dist/mtinbox.exe` (C#)

### 4.1 `app/Program.cs`

- `HelpText`: thêm dòng cho các cờ mới; bỏ câu “Không có tuyệt chọn nhập token/cookie”.
- `ParseArgs` thêm: `--token <token>`, `--token-file <file>`, `--page-id <id>`, `--graph-base <url>` (chỉ test), `--cookie <string>`, `--cookie-file <file>`.
  - `--token-file` / `--cookie-file`: đọc UTF-8, `Trim()`, bỏ BOM; file không tồn tại → lỗi rõ ràng.
  - `--page-id` chỉ nhận chữ số (rỗng thì thôi).
  - `--graph-base` chỉ nhận URL `http://127.0.0.1...` hoặc `https://...`, cắt `/` cuối.
- `Validate`: không in giá trị token/cookie trong thông báo lỗi.

### 4.2 `app/RunnerEngine.cs`

- `RunnerConfig` thêm: `public string Token = ""; public string PageId = ""; public string Cookie = ""; public string GraphBase = "";`.
- `SnapJs` + `PageSnap`: thêm `tokenStart`, `tokenStartLabel`, `tokenStartDisabled`, `tokenStop`, `tokenStatus`, `tokenBox` (đọc từ `#mt-token-batch-start`, `#mt-token-batch-stop`, `#mt-token-batch-status`, `#mt-token-box`). Trong `GetSnap` gán vào `PageSnap` các trường mới `TokenStart`, `TokenStartLabel`, `TokenStop`, `TokenStatus` (bool? cho `TokenStartDisabled`).
- `ReadExtState`: đọc thêm `psid` của khách (`ci.psid = Core clean?` — chỉ cần `Util.Str(c, "psid")`), thêm vào `CustomerInfo` (`public string psid = "";`); đọc checkpoint token từ `mtinbox_token_batch_v1` vào `ExtState.TokenCheckpoint` (cùng class `Checkpoint`). Giữ nguyên `batchCheckpoint`.
- `OnPageEvent` (hộp thoại `window.confirm`): khi `dialogMode == "batch"`, regex chấp nhận thêm `Gửi bằng token|Tiếp tục gửi token`.
- `RunCycle`:
  - Đầu vào: `bool tokenMode = !string.IsNullOrEmpty(cfg.Token);`
  - Sau `EnsurePanelOpen()` và trước `ReadExtState()`: nếu `tokenMode` gọi `SetTokenStorage()`:
    ```csharp
    string js = "chrome.storage.local.set({mtinbox_token_v1:{token:" + Util.JsLit(cfg.Token) + ",pageId:" + Util.JsLit(cfg.PageId) + ",savedAt:Date.now()},mtinbox_graph_base_v1:" + Util.JsLit(cfg.GraphBase) + "})";
    WorkerEval(js);
    Thread.Sleep(400);
    ```
    `Util.JsLit("")` phải cho chuỗi rỗng (graph base rỗng = mặc định). Không log token.
  - Chọn phần tử điều khiển theo mode: `startBtn = tokenMode ? "#mt-token-batch-start" : "#mt-batch-start"`; stop tương tự `tokenStop`/`Stop`; status tương tự; checkpoint tương tự (`TokenCheckpoint`/`Checkpoint`).
  - `SetBatchInputs()` giữ nguyên (2 ô delay/max dùng chung).
  - Điều kiện idle: dùng start label/disabled của mode đang chọn (token mode: `snap.TokenStartDisabled == true || string.IsNullOrEmpty(snap.TokenStartLabel)` → idle; log nút `snap.TokenStartLabel`).
  - Click start: `QuerySelector(startBtn)`; chờ active bằng `s.Stop || s.TokenStop` (theo mode).
  - Vòng poll: khi active, log tiến độ từ checkpoint của mode; `ClickBatchStop()` đổi selector theo mode (truyền tham số hoặc thêm `ClickTokenStop()`).
  - Hộp thoại bị từ chối: như cũ.
  - Kết thúc: `IsFinalEvent` thêm các tiền tố `Đã gửi xong ` (nếu dùng) và giữ `Đã gửi tự động xong`, `Đã dừng tự động gửi` (token batch dùng đúng 2 tiền tố này — xem 3.4 nên `IsFinalEvent` không cần đổi nhiều). Outcome: `Đã gửi tự động xong` → `done`; `Đã dừng tự động gửi` → `cancelled` (EventText có lý do lỗi token/rate-limit). Với token mode, không cần chờ trang chuyển hướng; vẫn dùng vòng poll hiện có (bỏ nhánh chờ `s.Href` thay đổi nếu có).
  - Sau khi xong, `RunCycles` cũ dùng `res.Next.StartDisabled == false && StartLabel...` để biết còn khách — với token mode dùng `Next.TokenStartDisabled == false && Next.TokenStartLabel` (thêm helper `HasMore(snap, tokenMode)`); nếu còn khách thì tiếp tục như hiện tại. Lưu ý: token mode không có khái niệm "Đã gửi xong toàn bộ" khi hết lượt theo `--max-per-cycle`; nếu đạt cycles thì dừng như cũ.
- `Run()`: sau `ConnectPage()` và trước `Navigate(cfg.InboxUrl)` gọi `ApplyCookies()` nếu `cfg.Cookie` khác rỗng:
  - Tách cookie header theo `;`, mỗi phần `name=value` (bỏ qua phần rỗng/không có `=`); với mỗi cookie gọi `EnsurePageCdp().Send("Network.setCookie", dict)` với `name`, `value`, `domain=".facebook.com"`, `path="/"`, `secure=true`, `httpOnly=true` (có thể set thêm `url="https://www.facebook.com/"` thử nếu cách domain bị từ chối). Lỗi → ném exception rõ ràng, không in value cookie.
  - Log: `Đã nạp N cookie đăng nhập vào profile (không ghi giá trị).`
  - Trong dòng log cấu hình: thêm `+ (tokenMode ? ", gửi bằng token (Graph API)" : "") + (cookie ? ", có cookie đăng nhập" : "")` — không bao giờ log giá trị.
- `RunnerVersion = "0.7.0"`.
- `app/Cdp.cs`: không cần sửa (đã có `Util.JsLit`).

### 4.3 `app/MainForm.cs`

- `AppSettings` thêm `public string token = ""; public string pageId = ""; public string cookie = "";`.
- `BuildUi`: bỏ câu “KHÔNG nhập token/cookie Facebook…” trong `lblInfo`; thay bằng:
  `Nhập token Facebook (Graph API) để gửi không cần tạo Meta app, hoặc để trống để gửi qua trang như cũ. Cookie (tuỳ chọn) giúp đăng nhập sẵn profile riêng. Token/cookie chỉ lưu trên máy này, không ghi vào log.`
  Thêm nhóm “Token Facebook (Graph API) & cookie đăng nhập” (GroupBox riêng hoặc thêm hàng vào `grpSettings` — nhớ tăng chiều cao/RowCount cho đủ chỗ, cửa sổ vẫn vừa màn hình 1366×768):
  - `txtToken` (`UseSystemPasswordChar = true`, `Dock = Fill`), `txtPageId` (placeholder “Page ID (tuỳ chọn)”), `chkShowSecret` (“Hiện token/cookie”), `txtCookie` (`Multiline = true`, `UseSystemPasswordChar = true`, cao ~2 dòng, placeholder “Cookie Facebook (tuỳ chọn): c_user=...; xs=...; datr=...; sb=...”).
  - Nhãn: `Token Facebook (dán EAAB... hoặc token Page)`, `Page ID (tuỳ chọn — trống = lấy từ token)`, `Cookie đăng nhập (tuỳ chọn)`.
  - `chkShowSecret.CheckedChanged` → đổi `UseSystemPasswordChar` cho cả `txtToken` và `txtCookie`.
- `LoadSettings` / `SaveSettings`: đọc/ghi `token`, `pageId`, `cookie`.
- `StartRun(...)`: gán `cfg.Token = settings.token.Trim(); cfg.PageId = settings.pageId.Trim(); cfg.Cookie = settings.cookie.Trim();`. (Token có thể chứa dấu cách? thực tế không; `.Trim()` là đủ.)
- Không hiển thị token/cookie trong `txtLog`.

## 5. Cookie (phần đơn giản, làm sau khi token chạy được)

- Cookie **chỉ dùng ở .exe** để đăng nhập sẵn profile Chromium/Edge riêng (mục 4.2 `ApplyCookies`). Extension KHÔNG cần ô cookie (tab đã có phiên đăng nhập của trình duyệt).
- Không làm gửi tin trực tiếp bằng cookie qua API nội bộ Facebook trong đợt này (dễ vỡ, không kiểm chứng được với Facebook thật).
- `runner/mtinbox-runner.mjs`: KHÔNG bắt buộc sửa. Nếu còn thời gian mới thêm `--token`, `--page-id` tương tự .exe.

## 6. Test bắt buộc

1. Cập nhật các chỗ hard-code `0.6.2` trong test khi nâng version: `tests/exe.test.mjs` (2 assert version + thông báo ok), `tests/mock/inbox.html` (`getManifest` version → `0.7.0`), `tests/run-test.mjs`, `tests/runner.test.mjs` (`v0.6.2` → đọc từ manifest hoặc `v0.7.0`).
2. `node tests/core.test.cjs` — có test mới cho mục 3.2.
3. Viết mới `tests/token.test.mjs` (E2E, mock hoàn toàn trên 127.0.0.1, không gọi Facebook):
   - Dựng server mock:
     - Inbox: phục vụ `tests/mock/inbox.html` như `tests/exe.test.mjs` (chỉ để extension nạp panel).
     - Graph mock (cùng server hoặc server riêng, khác path): `GET /v21.0/me?fields=id,name` (chỉ chấp nhận header `Authorization: Bearer TESTTOKEN`, sai → HTTP 400 JSON `{error:{message:'Invalid OAuth access token.',type:'OAuthException',code:190}}`); `POST /v21.0/me/message_attachments` → `{attachment_id:'att_1'}`; `POST /v21.0/me/messages` → ghi lại body form (`recipient`, `messaging_type`, `message`), trả `{message_id:'m_<n>'}`. Ghi log request để assert.
   - Tạo bản copy tạm của `mtinbox/` thêm match `http://127.0.0.1/*` (y hệt cách `tests/exe.test.mjs` đang làm) để chạy extension thật.
   - Backup JSON có 2 khách `pending`, mỗi khách có `psid` số (vd `100001`, `100002`), template 3 dòng có `{full_name}`.
   - Chạy `dist/mtinbox.exe` với: `--mode hidden --cycles 1 --delay-sec 3 --max-per-cycle 2 --no-quiet-hours --import-backup <file> --token TESTTOKEN --graph-base http://127.0.0.1:<port>/v21.0 --extension <ext tạm> --profile <tmp> --port <port> --log-file ... --state-file ... --keep-open`.
   - Assert (in ra `ok ...` như các test khác):
     - Có đúng 2 request gửi tin; `recipient` là `{"id":"100001"}` rồi `{"id":"100002"}`; `messaging_type` = `UPDATE`; `message` parse ra có `text` chứa đủ xuống dòng `\n` (3 dòng, đúng `{full_name}` đã thay).
     - Sau khi xong, khách được đánh dấu `sent` trong storage extension (đọc qua CDP hoặc kiểm tra qua log/backup? Cách chắc chắn: đọc `mtinbox_state_v1` trong service worker qua CDP như `tests/runner.test.mjs` đang làm; nếu phức tạp, assert qua log của exe + event `Đã gửi tự động xong 2/2 khách bằng token`), checkpoint `mtinbox_token_batch_v1` đã bị xoá/không còn khách.
     - `runner.log` KHÔNG chứa `TESTTOKEN`; `runner-state.json` không chứa token.
     - `dist/mtinbox.exe` thoát mã 0 (hoặc dừng sạch sau khi test gửi tín hiệu đóng/`--cycles 1`).
   - Ca lỗi token: chạy lại với `--token SAI` (hoặc token mà mock trả 190): không có request `/messages` nào; khách vẫn `pending`; log có `Token không hợp lệ`.
   - Đóng server, xoá thư mục tạm trong `finally`.
4. Chạy lại toàn bộ test cũ (bắt buộc pass):
   ```
   node tests/core.test.cjs
   node tests/run-test.mjs
   node tests/run-scan-test.mjs
   node tests/runner.test.mjs
   node build/build-exe.mjs
   node tests/exe.test.mjs
   node tests/token.test.mjs
   ```
   (`node build/build-exe.mjs` phải chạy trước `exe.test.mjs` và `token.test.mjs` để nhúng extension + C# mới.)

## 7. Tài liệu + build

- `README.md`, `mtinbox/README.md`, `runner/README.md`: cập nhật chỗ đang ghi “không nhận token/cookie / không gọi API nội bộ / không đọc cookie” cho đúng thực tế mới; thêm mục ngắn hướng dẫn **Gửi bằng token** (dán token Page `EAAB...` + Page ID nếu có, Kiểm tra token, khách cần `psid` trong backup JSON, tối đa 1 ảnh, nút Dừng, checkpoint) và **Cookie đăng nhập** cho .exe; thêm mục changelog `0.7.0` ở đầu.
- `mtinbox/README.md`: ghi rõ backup JSON cần trường `"psid"` (chuỗi số) cho từng khách để gửi bằng token; khách quét từ DOM không có PSID nên vẫn dùng luồng DOM.
- Chạy `node build/build-exe.mjs` lần cuối để `dist/mtinbox.exe` chứa extension 0.7.0 + C# mới.

## 8. Thứ tự làm (làm lần lượt, tự kiểm tra sau mỗi bước)

1. `core.js` + `tests/core.test.cjs` → chạy `node tests/core.test.cjs`.
2. `manifest.json` + `background.js` (kiểm tra cú pháp bằng `node --check mtinbox/src/background.js`).
3. `content.js` (kiểm tra `node --check mtinbox/src/content.js`; sửa `tests/mock/inbox.html` version; chạy `node tests/run-test.mjs` đảm bảo không hỏng luồng DOM).
4. `app/RunnerEngine.cs`, `app/Program.cs`, `app/MainForm.cs` → `node build/build-exe.mjs` (lỗi biên dịch C# sẽ hiện ở đây; sửa theo đúng C# 5).
5. `tests/token.test.mjs` → chạy; sửa cho tới khi pass.
6. Chạy lại toàn bộ test mục 6.4.
7. Cập nhật docs.

## 9. KHÔNG được làm

- Không xoá/đổi luồng DOM, selector cũ, hay test cũ.
- Không thêm tính năng tự động gửi không có nút bấm/xác nhận, không bỏ nút Dừng, không bỏ checkpoint.
- Không gửi token/cookie ra ngoài Facebook/`graph.facebook.com` (chỉ `mtinbox_graph_base_v1` khi test trỏ localhost).
- Không sửa `runner/mtinbox-runner.mjs` nếu token/exe/tests chưa xong.
- Không commit/push.
- Nếu bí ở đâu, ghi rõ vào báo cáo cuối cùng thay vì bịa kết quả test.
