# mtinbox

Tiện ích Chrome (Manifest V3) hỗ trợ soạn tin nhanh trong hộp thư Messenger / Meta Business Suite: quét toàn bộ hội thoại trong inbox, xuất/nhập danh sách khách dạng `.json` (kèm ảnh đính kèm, ảnh đại diện, mẫu tin), điền sẵn tin nhắn + ảnh vào ô chat và bấm Gửi **một lần cho đúng khách đang mở** khi bạn bấm “Điền & gửi” — hoặc bấm **“Tự động gửi N khách”** một lần để extension tự mở từng khách chờ gửi, đính ảnh, điền tin, bấm Gửi đúng một lần/khách, chờ xác nhận, nghỉ giữa các tin rồi sang khách kế tiếp.

**Nguyên tắc an toàn:** mặc định extension không gọi API nội bộ của Facebook/Meta, không đọc cookie, không sửa header, không chạy nền — mọi tin đều đi qua nút Gửi của chính trang; lượt gửi tự động chỉ bắt đầu khi bạn bấm và xác nhận, có giới hạn số khách mỗi lượt, có thời gian nghỉ, có nút **Dừng tự động**, và **tự dừng ngay** khi không xác nhận được đúng tên khách / ô chat trống / ảnh đủ và tải xong / tin đã gửi (không bao giờ bấm Gửi lần hai). Hộp thoại chỉ mở/ẩn khi bấm biểu tượng mtinbox trên thanh công cụ. Ngoài ra có chế độ **gửi bằng token Page (Graph API)** do bạn chủ động dán token — chỉ gửi khi bấm nút + xác nhận, token chỉ lưu trên máy và không ghi vào log/backup.

## Cấu trúc

```text
mtinbox/                 Tiện ích Chrome (MV3) — thư mục để Load unpacked
  manifest.json
  src/core.js            Hàm thuần: xử lý danh sách, mẫu tin, backup JSON
  src/content.js         Panel, quét hội thoại, đính ảnh, điền & gửi, tự động gửi lần lượt
  src/background.js      Service worker: toggle panel, chèn content script khi cần
  src/panel.css          Giao diện panel (shadow DOM)
  runner-wake.html/.js   Trang phụ chỉ để runner đánh thức service worker khi Chrome cho ngủ
  README.md              Hướng dẫn sử dụng chi tiết (tiếng Việt)
runner/                  Phần mềm chạy mtinbox trong profile Chromium/Edge riêng (ẩn, theo lịch)
  mtinbox-runner.mjs     Runner Node.js ≥ 22, không cần cài gói npm — xem runner/README.md
  README.md              Hướng dẫn runner, giờ nghỉ, giới hạn ngày, an toàn & giới hạn
  *.bat                  Lối tắt Windows: đăng nhập/cài đặt & chạy ẩn ngày đêm
app/                     Mã nguồn C# (.NET Framework 4.x) của bản .exe có giao diện cài đặt
build/build-exe.mjs      Script build .exe (nhúng sẵn extension, không cần Node khi chạy)
dist/mtinbox.exe         Bản Windows .exe dựng sẵn — nhấp đôi để mở cửa sổ cài đặt
tests/
  core.test.cjs          Unit test (22 test)
  run-test.mjs           E2E trên trang mock qua Chrome/Edge headless + CDP (42 check)
  run-scan-test.mjs      Test extension thật (Load unpacked) trên mock Business Suite (8 check)
  runner.test.mjs        E2E runner Node thật (ẩn) trên mock: nhập backup, tự gửi 2 khách, kiểm tra xuống dòng
  exe.test.mjs           E2E bản .exe: nhúng extension, chạy ẩn trên mock, tự gửi 2 khách, kiểm tra xuống dòng
  token.test.mjs         E2E gửi bằng token qua mock Graph API: xuống dòng, ảnh upload trước, checkpoint, token sai
  mock/                  Trang inbox & danh sách hội thoại giả lập
```

## Bản .exe cho Windows (khuyên dùng)

Nhấp đôi **`dist\mtinbox.exe`** (không cần cài Node.js hay extension thủ công — extension mtinbox v0.7.0 đã nhúng sẵn trong file .exe):

1. Bấm **“1. Đăng nhập && cài đặt (mở cửa sổ)”** → một cửa sổ Chromium/Edge **riêng** mở ra; đăng nhập Facebook **thủ công** trong cửa sổ đó (kể cả 2FA/CAPTCHA nếu có), rồi dùng panel mtinbox để quét khách / nhập backup / đặt mẫu tin + ảnh. Đóng cửa sổ khi xong.
2. Bấm **“Chạy thử 2 khách”** để kiểm tra nội dung thật trong Facebook (kể cả xuống dòng).
3. Chọn cài đặt ngay trên cửa sổ (chạy ẩn, nghỉ giây/tin, tối đa mỗi lượt, số lượt, giới hạn tin/ngày, giờ nghỉ, nghỉ giữa lượt, nhập backup…) rồi bấm **“Bắt đầu chạy”**. Bấm **“Dừng”** để dừng sau khách hiện tại; tiến độ được lưu để tiếp tục lần sau.

**Gửi bằng token Facebook (Graph API, không cần tạo Meta app):** trong panel **Soạn tin** → dán token Page (`EAAB...`) → bấm **Lưu token** rồi **Kiểm tra token** / **Lấy danh sách Page** → chọn Page có thể gửi trong danh sách xổ xuống (hoặc điền Page ID thủ công; trống = lấy từ token) → nhập backup JSON có trường `"psid"` (ID số của khách) cho từng khách → bấm **Gửi bằng token N khách** (có hộp thoại xác nhận, nút **Dừng gửi token**, tự lưu checkpoint để **Tiếp tục gửi token**). Chế độ token gửi tối đa **1 ảnh mỗi tin** (upload ảnh trước rồi gửi kèm `attachment_id` trong cùng tin); lỗi token hết hạn / bị giới hạn tần suất / mất mạng thì tự dừng và giữ nguyên khách “Chờ gửi”. Token chỉ lưu trong trình duyệt/máy này, **không ghi vào log, state hay backup**; không có tin nào tự gửi khi chưa bấm nút và xác nhận. Trên cửa sổ `.exe` có sẵn ô **Token Facebook**, nút **Lấy danh sách Page** + danh sách chọn Page (tự dùng page token của Page đã chọn khi gửi), ô **Page ID**, **Cookie đăng nhập** (tuỳ chọn, để đăng nhập sẵn profile riêng) và tham số dòng lệnh `--token`/`--token-file`, `--page-id`, `--list-pages`, `--cookie`/`--cookie-file`. Khi để trống token, phần mềm chạy luồng DOM qua trang như cũ (chỉ điều khiển trình duyệt riêng đã đăng nhập thủ công, không né phát hiện, không vượt CAPTCHA/2FA). Chi tiết & cảnh báo giới hạn Meta: xem [`runner/README.md`](runner/README.md). Build lại .exe bằng `node build/build-exe.mjs`; test bằng `node tests/exe.test.mjs` và `node tests/token.test.mjs`.

## Cài đặt

1. Mở `chrome://extensions` (hoặc `edge://extensions`), bật **Developer mode**.
2. Chọn **Load unpacked** → chọn thư mục `mtinbox/`.
3. Mở hộp thư fanpage trên `business.facebook.com` hoặc `facebook.com`, bấm biểu tượng **mtinbox** trên thanh công cụ để mở panel.

Chi tiết cách dùng (quét hội thoại, xuất/nhập `.json`, ảnh đính kèm, tự động gửi lần lượt, các chốt an toàn khi gửi) xem tại [`mtinbox/README.md`](mtinbox/README.md).

## Chạy test

Không cần cài gói nào — chỉ cần Node.js và Chrome/Edge (đặt biến môi trường `CHROME_PATH` nếu trình duyệt không nằm ở đường dẫn mặc định):

```bash
node tests/core.test.cjs
node tests/run-test.mjs
node tests/run-scan-test.mjs
node tests/runner.test.mjs
node build/build-exe.mjs
node tests/exe.test.mjs
node tests/token.test.mjs
```

Các test dùng trang giả lập cục bộ và mock Graph API trên `127.0.0.1`, không đăng nhập và không gửi tin thật lên Facebook.

## Phiên bản

- `0.7.0` — **Gửi bằng token Facebook (Graph API, không cần Meta app)**: dán token Page, bấm **Kiểm tra token** / **Lấy danh sách Page** để chọn Page có thể gửi (hoặc điền Page ID thủ công), gửi cho khách “Chờ gửi” có `psid` trong backup JSON; tối đa 1 ảnh mỗi tin (upload trước rồi gửi kèm `attachment_id`); có xác nhận, nút **Dừng gửi token**, checkpoint **Tiếp tục gửi token**; lỗi token/rate-limit/mạng tự dừng và giữ khách chờ gửi. **Bản `.exe`**: thêm ô Token/Page ID/Cookie đăng nhập (tuỳ chọn) và tham số `--token`, `--token-file`, `--page-id`, `--cookie`, `--cookie-file`, `--graph-base`; token/cookie chỉ lưu trên máy, không ghi log/state/backup. Luồng DOM qua trang vẫn là mặc định khi không có token. Kèm test `tests/token.test.mjs` (mock Graph API).
- `0.6.2` — **Xuống dòng chuẩn hơn trên Facebook thật**: mỗi dòng mới được chèn bằng đúng đường phím **Shift+Enter** của trình soạn (không bao giờ bấm Enter gửi), chỉ chuyển sang cách khác khi DOM chưa thực sự có dòng mới; trước khi gửi vẫn kiểm tra lại đủ dòng và không còn ký tự `\n` thô. Panel hiện phiên bản đang chạy (vd `v0.6.2`) cạnh chữ mtinbox để biết chắc extension đã được reload. **Thêm `runner/`**: phần mềm Node.js chạy mtinbox trong profile Chromium/Edge **riêng** (không đụng trình duyệt hằng ngày), có thể chạy **ẩn** (`--mode hidden`, headless) theo lịch 24/7: tự bấm **Tự động gửi / Tiếp tục gửi** thay bạn, giờ nghỉ mặc định 22:00–07:00, giới hạn tin/ngày, nghỉ giữa các lượt, tự dừng khi bất thường, log + lưu checkpoint. Không stealth/anti-detection, không API nội bộ, không đọc cookie; cần đăng nhập thủ công một lần ở chế độ hiển thị. Xem [`runner/README.md`](runner/README.md). **Bản `.exe` cho Windows**: `dist/mtinbox.exe` (giao diện cài đặt đầy đủ, nhúng sẵn extension, không cần Node.js; phiên bản 0.6.2 dùng đăng nhập thủ công một lần trong profile riêng — 0.7.0 bổ sung ô token/cookie).
- `0.6.1` — **Giữ xuống dòng khi gửi**: mẫu tin nhiều dòng được chèn vào ô soạn bằng lệnh xuống dòng thật của trình soạn (giống Shift+Enter, không dùng Enter gửi) thay vì ký tự `\n` thô, và được kiểm tra lại ngay trước khi bấm Gửi để tin đi giữ đúng các dòng như trong ô điền. **Lưu tiến độ & tiếp tục gửi**: lượt tự động gửi lưu tiến độ sau mỗi khách (kể cả khi Dừng, gặp lỗi, tải lại trang hay đóng tab); panel hiện “Lượt trước đã gửi X/Y, còn N khách”, nút **Tiếp tục gửi N khách** làm nốt đúng các khách còn lại (dùng mẫu tin/ảnh hiện tại, không gửi lại khách đã xong) và nút **Bắt đầu lượt mới**. Khách đã bấm Gửi nhưng chưa xác nhận được tin đã đi được đánh dấu “Lỗi” để không bị tự gửi lại khi tiếp tục.
- `0.6.0` — **Tự động gửi lần lượt** trong tab Soạn tin: một lần bấm + xác nhận để tự mở từng khách “Chờ gửi” (theo dòng đã quét hoặc link hội thoại), kiểm tra đúng tên hội thoại + ô chat trống, đính ảnh và chờ ảnh tải xong, điền tin theo `{full_name}`, bấm Gửi đúng một lần/khách, chờ xác nhận, đánh dấu “Đã gửi”, nghỉ giữa các tin (mặc định 6 giây, tối thiểu 3) rồi sang khách kế. Có “Tối đa mỗi lượt” (mặc định 30, 0 = tất cả), nút **Dừng tự động**, khoá thao tác giữa chừng, và tự dừng kèm cảnh báo khi có bất thường (không thấy dòng, sai tên hội thoại, ô chat có sẵn nội dung, thiếu/ảnh chưa xong, không xác nhận được đã gửi — không bấm Gửi lần hai, không Enter).
- `0.5.2` — “Điền & gửi” cho cả tin có ảnh: chờ đủ số ảnh + ảnh tải xong (progressbar “Đang tải” mất, nút Gửi của trang bật) + kiểm tra lại ngay trước khi bấm; chỉ bấm Gửi đúng một lần, không gửi trùng; thiếu ảnh/ảnh chưa xong thì không gửi.
