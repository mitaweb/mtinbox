# mtinbox

Tiện ích Chrome (Manifest V3) hỗ trợ soạn tin nhanh trong hộp thư Messenger / Meta Business Suite: quét toàn bộ hội thoại trong inbox, xuất/nhập danh sách khách dạng `.json` (kèm ảnh đính kèm, ảnh đại diện, mẫu tin), điền sẵn tin nhắn + ảnh vào ô chat và bấm Gửi **một lần cho đúng khách đang mở** khi bạn bấm “Điền & gửi” — hoặc bấm **“Tự động gửi N khách”** một lần để extension tự mở từng khách chờ gửi, đính ảnh, điền tin, bấm Gửi đúng một lần/khách, chờ xác nhận, nghỉ giữa các tin rồi sang khách kế tiếp.

**Nguyên tắc an toàn:** không gọi API nội bộ của Facebook/Meta, không đọc cookie, không sửa header, không chạy nền. Mọi tin đều đi qua nút Gửi của chính trang; lượt gửi tự động chỉ bắt đầu khi bạn bấm và xác nhận, có giới hạn số khách mỗi lượt, có thời gian nghỉ, có nút **Dừng tự động**, và **tự dừng ngay** khi không xác nhận được đúng tên khách / ô chat trống / ảnh đủ và tải xong / tin đã gửi (không bao giờ bấm Gửi lần hai). Hộp thoại chỉ mở/ẩn khi bấm biểu tượng mtinbox trên thanh công cụ.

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
tests/
  core.test.cjs          Unit test (16 test)
  run-test.mjs           E2E trên trang mock qua Chrome/Edge headless + CDP (42 check)
  run-scan-test.mjs      Test extension thật (Load unpacked) trên mock Business Suite (8 check)
  runner.test.mjs        E2E runner thật (ẩn) trên mock: nhập backup, tự gửi 2 khách, kiểm tra xuống dòng
  mock/                  Trang inbox & danh sách hội thoại giả lập
```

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
```

Các test dùng trang giả lập cục bộ, không đăng nhập và không gửi tin thật lên Facebook.

## Phiên bản

- `0.6.2` — **Xuống dòng chuẩn hơn trên Facebook thật**: mỗi dòng mới được chèn bằng đúng đường phím **Shift+Enter** của trình soạn (không bao giờ bấm Enter gửi), chỉ chuyển sang cách khác khi DOM chưa thực sự có dòng mới; trước khi gửi vẫn kiểm tra lại đủ dòng và không còn ký tự `\n` thô. Panel hiện phiên bản đang chạy (vd `v0.6.2`) cạnh chữ mtinbox để biết chắc extension đã được reload. **Thêm `runner/`**: phần mềm Node.js chạy mtinbox trong profile Chromium/Edge **riêng** (không đụng trình duyệt hằng ngày), có thể chạy **ẩn** (`--mode hidden`, headless) theo lịch 24/7: tự bấm **Tự động gửi / Tiếp tục gửi** thay bạn, giờ nghỉ mặc định 22:00–07:00, giới hạn tin/ngày, nghỉ giữa các lượt, tự dừng khi bất thường, log + lưu checkpoint. Không stealth/anti-detection, không API nội bộ, không đọc cookie; cần đăng nhập thủ công một lần ở chế độ hiển thị. Xem [`runner/README.md`](runner/README.md).
- `0.6.1` — **Giữ xuống dòng khi gửi**: mẫu tin nhiều dòng được chèn vào ô soạn bằng lệnh xuống dòng thật của trình soạn (giống Shift+Enter, không dùng Enter gửi) thay vì ký tự `\n` thô, và được kiểm tra lại ngay trước khi bấm Gửi để tin đi giữ đúng các dòng như trong ô điền. **Lưu tiến độ & tiếp tục gửi**: lượt tự động gửi lưu tiến độ sau mỗi khách (kể cả khi Dừng, gặp lỗi, tải lại trang hay đóng tab); panel hiện “Lượt trước đã gửi X/Y, còn N khách”, nút **Tiếp tục gửi N khách** làm nốt đúng các khách còn lại (dùng mẫu tin/ảnh hiện tại, không gửi lại khách đã xong) và nút **Bắt đầu lượt mới**. Khách đã bấm Gửi nhưng chưa xác nhận được tin đã đi được đánh dấu “Lỗi” để không bị tự gửi lại khi tiếp tục.
- `0.6.0` — **Tự động gửi lần lượt** trong tab Soạn tin: một lần bấm + xác nhận để tự mở từng khách “Chờ gửi” (theo dòng đã quét hoặc link hội thoại), kiểm tra đúng tên hội thoại + ô chat trống, đính ảnh và chờ ảnh tải xong, điền tin theo `{full_name}`, bấm Gửi đúng một lần/khách, chờ xác nhận, đánh dấu “Đã gửi”, nghỉ giữa các tin (mặc định 6 giây, tối thiểu 3) rồi sang khách kế. Có “Tối đa mỗi lượt” (mặc định 30, 0 = tất cả), nút **Dừng tự động**, khoá thao tác giữa chừng, và tự dừng kèm cảnh báo khi có bất thường (không thấy dòng, sai tên hội thoại, ô chat có sẵn nội dung, thiếu/ảnh chưa xong, không xác nhận được đã gửi — không bấm Gửi lần hai, không Enter).
- `0.5.2` — “Điền & gửi” cho cả tin có ảnh: chờ đủ số ảnh + ảnh tải xong (progressbar “Đang tải” mất, nút Gửi của trang bật) + kiểm tra lại ngay trước khi bấm; chỉ bấm Gửi đúng một lần, không gửi trùng; thiếu ảnh/ảnh chưa xong thì không gửi.
