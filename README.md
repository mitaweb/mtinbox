# mtinbox

Tiện ích Chrome (Manifest V3) hỗ trợ soạn tin nhanh trong hộp thư Messenger / Meta Business Suite: quét toàn bộ hội thoại trong inbox, xuất/nhập danh sách khách dạng `.json` (kèm ảnh đính kèm, ảnh đại diện, mẫu tin), điền sẵn tin nhắn + ảnh vào ô chat và bấm Gửi **một lần cho đúng khách đang mở** khi bạn bấm “Điền & gửi”.

**Nguyên tắc an toàn:** không gọi API nội bộ của Facebook/Meta, không đọc cookie, không sửa header, không tự động gửi hàng loạt, không chạy nền. Mọi tin gửi đều do bạn bấm cho từng khách; hộp thoại chỉ mở/ẩn khi bấm biểu tượng mtinbox trên thanh công cụ.

## Cấu trúc

```text
mtinbox/                 Tiện ích Chrome (MV3) — thư mục để Load unpacked
  manifest.json
  src/core.js            Hàm thuần: xử lý danh sách, mẫu tin, backup JSON
  src/content.js         Panel, quét hội thoại, đính ảnh, điền & gửi
  src/background.js      Service worker: toggle panel, chèn content script khi cần
  src/panel.css          Giao diện panel (shadow DOM)
  README.md              Hướng dẫn sử dụng chi tiết (tiếng Việt)
tests/
  core.test.cjs          Unit test (16 test)
  run-test.mjs           E2E trên trang mock qua Chrome/Edge headless + CDP (32 check)
  run-scan-test.mjs      Test extension thật (Load unpacked) trên mock Business Suite (7 check)
  mock/                  Trang inbox & danh sách hội thoại giả lập
```

## Cài đặt

1. Mở `chrome://extensions` (hoặc `edge://extensions`), bật **Developer mode**.
2. Chọn **Load unpacked** → chọn thư mục `mtinbox/`.
3. Mở hộp thư fanpage trên `business.facebook.com` hoặc `facebook.com`, bấm biểu tượng **mtinbox** trên thanh công cụ để mở panel.

Chi tiết cách dùng (quét hội thoại, xuất/nhập `.json`, ảnh đính kèm, các chốt an toàn khi gửi) xem tại [`mtinbox/README.md`](mtinbox/README.md).

## Chạy test

Không cần cài gói nào — chỉ cần Node.js và Chrome/Edge (đặt biến môi trường `CHROME_PATH` nếu trình duyệt không nằm ở đường dẫn mặc định):

```bash
node tests/core.test.cjs
node tests/run-test.mjs
node tests/run-scan-test.mjs
```

Các test dùng trang giả lập cục bộ, không đăng nhập và không gửi tin thật lên Facebook.

## Phiên bản

- `0.5.2` — “Điền & gửi” cho cả tin có ảnh: chờ đủ số ảnh + ảnh tải xong (progressbar “Đang tải” mất, nút Gửi của trang bật) + kiểm tra lại ngay trước khi bấm; chỉ bấm Gửi đúng một lần, không gửi trùng; thiếu ảnh/ảnh chưa xong thì không gửi.
