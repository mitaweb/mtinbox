# mtinbox runner

## Bản .exe cho Windows (khuyên dùng — không cần cài Node.js)

Nhấp đôi **`dist\mtinbox.exe`** trong thư mục repo (hoặc chép riêng file .exe này đi đâu cũng được — extension mtinbox v0.7.0 đã nhúng sẵn bên trong, không cần thư mục `mtinbox/` hay Node.js):

- Cửa sổ phần mềm có sẵn **toàn bộ cài đặt**: chạy ẩn (headless), nghỉ giữa mỗi tin, tối đa mỗi lượt, số lượt (0 = 24/7), giới hạn tin/ngày, giờ nghỉ, nghỉ giữa các lượt, nghỉ sau bất thường, thời gian chờ đăng nhập, trang inbox, trình duyệt, file backup cần nhập, dry-run, **Token Facebook (Graph API)**, nút **Lấy danh sách Page** + chọn Page, **Page ID** (tuỳ chọn) và **Cookie đăng nhập** (tuỳ chọn).
- Nút **“1. Đăng nhập && cài đặt (mở cửa sổ)”**: mở cửa sổ Chromium/Edge **riêng** (profile `%USERPROFILE%\.mtinbox-runner\profile`), tự mở panel mtinbox, **không gửi tin**. Anh/chị đăng nhập Facebook thủ công một lần (kể cả 2FA/CAPTCHA), quét khách/nhập backup/đặt mẫu tin + ảnh, rồi đóng cửa sổ.
- Nút **“Chạy thử 2 khách”**: gửi thử tối đa 2 khách theo chế độ đang chọn (nên chạy thử và kiểm tra tin thật trong Facebook trước).
- Nút **“Bắt đầu chạy”**: chạy theo đúng cài đặt trên cửa sổ; **“Dừng”** để dừng sau khách hiện tại (nếu đã bấm Gửi thì chờ xác nhận, tiến độ được lưu); **“Mở thư mục dữ liệu”** mở `%USERPROFILE%\.mtinbox-runner\` (profile, log, state, extension đã giải nén).
- Cài đặt được lưu trong `%USERPROFILE%\.mtinbox-runner\app-settings.json`. File .exe vẫn dùng được tham số dòng lệnh như bản Node (`dist\mtinbox.exe --mode hidden --cycles 0 ...`).
- **Token/cookie (tuỳ chọn)**: điền **Token Facebook** (`EAAB...`), bấm **Lấy danh sách Page** rồi chọn Page có thể gửi (hoặc điền **Page ID** thủ công; trống = lấy từ token) để gửi qua Graph API không cần Meta app. Nếu token là user token, phần mềm tự lấy page token của Page đã chọn trước khi gửi (tối đa 1 ảnh mỗi tin; lỗi token/rate-limit/mạng thì tự dừng và giữ checkpoint). Điền **Cookie đăng nhập** (`c_user=...; xs=...; datr=...; sb=...`) để nạp sẵn phiên vào profile riêng trước khi mở trang. Token/cookie chỉ lưu trong `%USERPROFILE%\.mtinbox-runner\app-settings.json` trên máy này và **không ghi vào log/state**; để trống cả hai thì chạy như cũ: điều khiển trình duyệt riêng đã đăng nhập thủ công qua giao diện Facebook, không gọi API nội bộ, không né phát hiện. Phiên đăng nhập được lưu trong profile riêng nên các lần chạy ẩn sau không cần đăng nhập lại (đến khi Facebook hết phiên).
- Tham số dòng lệnh thêm cho `.exe`: `--token TOKEN`, `--token-file FILE`, `--page-id ID`, `--list-pages` (in danh sách Page có thể gửi của token), `--cookie STRING`, `--cookie-file FILE`, `--graph-base URL` (chỉ dùng cho test).
- Build lại từ mã nguồn: `node build/build-exe.mjs` (cần Windows có `csc.exe` của .NET Framework 4.x; mã nguồn trong `app/`). Test: `node tests/exe.test.mjs` và `node tests/token.test.mjs`.

Phần dưới là bản Node.js (`runner/mtinbox-runner.mjs`) cho ai muốn chạy bằng dòng lệnh hoặc trên macOS/Linux; hành vi giống hệt bản .exe.

---

Phần mềm chạy **mtinbox** trong một **profile Chromium/Edge riêng** (không đụng trình duyệt hằng ngày của anh/chị), có thể chạy **ẩn** (`--mode hidden`, headless) để tự gửi các khách đang “Chờ gửi” theo lịch: giờ nghỉ, giới hạn tin/ngày, nghỉ giữa các lượt, tự dừng khi bất thường, lưu log + tiến độ.

> **Quan trọng — đọc trước khi dùng**
> - Bản Node.js (`runner/mtinbox-runner.mjs`) **không nhận token/cookie Facebook, không né phát hiện, không giả lập dấu vân tay, không gọi API nội bộ Facebook, không đọc cookie, không vượt CAPTCHA/2FA**. Nó chỉ mở cửa sổ Chromium riêng, đăng nhập thủ công một lần, rồi bấm nút **Tự động gửi / Tiếp tục gửi** của extension mtinbox thay anh/chị. Bản `.exe` Windows (v0.7.0) có thêm ô **Token/Page ID/Cookie (tuỳ chọn)**: có token thì gửi trực tiếp qua Graph API (Send API của Meta, không cần Meta app) bằng token bạn dán; để trống thì chạy luồng DOM qua trang như mô tả dưới đây.
> - Mọi tin vẫn đi qua **chính nút Gửi của trang Facebook**, qua đúng các chốt an toàn của extension (đúng tên hội thoại, ô chat trống, ảnh đủ + tải xong, kiểm tra lại trước khi bấm, bấm Gửi đúng 1 lần, chờ xác nhận, không bấm Enter, không bấm lần hai).
> - Gửi tự động số lượng lớn / ban đêm có thể **vi phạm chính sách nhắn tin của Meta** hoặc khiến fanpage bị **giới hạn tần suất / khóa tính năng nhắn tin**. Chỉ nhắn khách đã đồng ý/đủ điều kiện. Nên thử **1–2 khách** trước, để thời gian nghỉ **≥ 6–10 giây**, giới hạn ngày thấp.
> - Chạy ẩn (headless) **chưa được kiểm thử trên Facebook thật** (chỉ test trên trang giả lập). Facebook có thể bắt đăng nhập lại / chặn headless / đổi giao diện; khi đó hãy dùng `--mode visible` (cửa sổ Chromium riêng, có thể thu nhỏ) hoặc tăng thời gian nghỉ. Không có gì đảm bảo “chạy ẩn” là không bị phát hiện.

## Yêu cầu

- Node.js **≥ 22** (dùng `fetch` + `WebSocket` có sẵn, **không cần cài npm package nào**).
- **Chromium** hoặc **Microsoft Edge** (khuyến nghị). Chrome bản mới có thể bỏ qua `--load-extension` khi chạy headless.
- Extension `mtinbox/` trong cùng repo (runner tự nạp bằng `--load-extension`).

## Lần đầu: đăng nhập + chuẩn bị dữ liệu (chế độ hiển thị)

Mở terminal tại thư mục repo:

```powershell
node runner\mtinbox-runner.mjs --mode visible --dry-run --keep-open
```

(hoặc nhấp đôi `runner\dang-nhap-va-cai-dat.bat`)

1. Một cửa sổ Chromium/Edge **riêng** mở ra với profile tại `%USERPROFILE%\.mtinbox-runner\profile` (không phải Chrome/Edge hằng ngày của anh/chị).
2. Đăng nhập Facebook **thủ công** trong cửa sổ đó (kể cả 2FA/CAPTCHA nếu có). Runner chỉ chờ, không đọc/không lưu mật khẩu.
3. Runner tự mở panel mtinbox trên trang inbox. Anh/chị dùng panel như bình thường để **Quét hội thoại** / **Nhập file (.json)** / dán danh sách khách, nhập **mẫu tin nhiều dòng**, chèn ảnh… (dữ liệu lưu trong profile runner).
4. Đóng cửa sổ trình duyệt để thoát runner.

Có thể nhập sẵn file backup đã xuất từ mtinbox mà không cần thao tác tay:

```powershell
node runner\mtinbox-runner.mjs --mode visible --import-backup "C:\duong\dan\mtinbox-du-lieu-2026-12-29.json" --dry-run --keep-open
```

(Backup nhập qua đúng chức năng **Nhập file** của extension: thêm khách, khôi phục mẫu tin + ảnh nếu profile đang trống. Vẫn cần đăng nhập Facebook thủ công lần đầu.)

## Chạy thử 1–2 khách (nên làm trước)

```powershell
node runner\mtinbox-runner.mjs --mode visible --cycles 1 --max-per-cycle 2 --delay-sec 10 --daily-cap 2
```

Kiểm tra trong Facebook xem 2 tin đã đi đúng nội dung (kể cả xuống dòng) chưa. Nếu ổn mới chạy ẩn / nhiều lượt.

## Chạy ẩn 24/7 (ngày đêm, có giờ nghỉ + giới hạn ngày)

```powershell
node runner\mtinbox-runner.mjs --mode hidden --cycles 0 --delay-sec 8 --max-per-cycle 30 --daily-cap 150
```

(hoặc nhấp đôi `runner\chay-an-ngay-dem.bat`)

Runner sẽ:
- Mở Chromium/Edge ẩn với profile riêng, mở trang inbox, đánh thức service worker của mtinbox (nếu Chrome đã cho nó ngủ) và mở panel qua đúng hàm xử lý nút biểu tượng trên thanh công cụ.
- Đặt “Nghỉ giữa mỗi tin” = `--delay-sec`, “Tối đa mỗi lượt” = `--max-per-cycle` trong panel.
- Bấm **Tự động gửi N khách** (hoặc **Tiếp tục gửi N khách** nếu đang có checkpoint), tự chấp nhận hộp thoại xác nhận của extension, theo dõi tiến độ từng khách.
- **Giờ nghỉ** (mặc định 22:00–07:00 theo giờ máy): không bắt đầu lượt mới trong giờ nghỉ; nếu đang gửi mà đến giờ nghỉ thì bấm **Dừng tự động**, chờ khách hiện tại xác nhận xong (không bấm Gửi thêm), lưu checkpoint rồi ngủ đến hết giờ nghỉ mới **Tiếp tục gửi** phần còn lại. Tắt bằng `--no-quiet-hours` nếu muốn gửi cả đêm.
- **Giới hạn ngày** (`--daily-cap`, mặc định 150 tin/ngày): đếm số khách chuyển sang “Đã gửi” trong ngày (lưu ở `runner-state.json`); đủ thì chờ qua ngày mới (với `--cycles 0`) hoặc dừng (với `--cycles 1`).
- **Nghỉ giữa các lượt** (`--cooldown-min`, mặc định 20 phút) khi còn khách chờ gửi; **nghỉ sau bất thường** (`--error-backoff-min`, mặc định 15 phút) rồi thử tiếp phần còn lại; gặp bất thường 3 lần liên tiếp thì dừng hẳn (mã thoát 2).
- Khách đã bấm Gửi nhưng chưa xác nhận được tin đã đi: extension đánh dấu **“Lỗi”** và runner **không bao giờ tự gửi lại** khách đó. Anh/chị kiểm tra trong Facebook, nếu tin đã đi thì chuyển trạng thái sang “Đã gửi”, nếu chưa thì gửi tay/xử lý rồi chạy lại.
- Hết khách “Chờ gửi” → tự thoát (mã 0). Hết hạn đăng nhập / bị chuyển về trang login → báo lỗi và thoát (cần chạy lại chế độ hiển thị để đăng nhập).
- `Ctrl+C`: dừng sau bước hiện tại (đang chờ xác nhận thì chờ xong mới thoát); nhấn `Ctrl+C` lần nữa để thoát ngay.

## Tuỳ chọn

| Tuỳ chọn | Mặc định | Ý nghĩa |
|---|---|---|
| `--mode visible\|hidden` | `visible` | `hidden` dùng `--headless=new` (không cửa sổ). |
| `--cycles N` | `1` | Số lượt tối đa; `0` = không giới hạn (24/7). |
| `--delay-sec N` | `6` | Nghỉ giữa mỗi tin, 3–300 giây. |
| `--max-per-cycle N` | `30` | Tối đa mỗi lượt, `0` = tất cả, tối đa 5000. |
| `--daily-cap N` | `150` | Tối đa tin/ngày (theo giờ máy), `0` = không giới hạn. |
| `--cooldown-min N` | `20` | Nghỉ giữa các lượt khi còn khách. |
| `--error-backoff-min N` | `15` | Nghỉ trước khi thử tiếp sau bất thường. |
| `--quiet-start HH:MM`, `--quiet-end HH:MM` | `22:00`, `07:00` | Giờ nghỉ (qua đêm hoặc trong ngày). |
| `--no-quiet-hours` | tắt | Gửi cả ban đêm. |
| `--import-backup FILE.json` | — | Nhập backup qua panel trước khi chạy. |
| `--dry-run` | tắt | Chỉ mở panel, in trạng thái, không bấm gửi. |
| `--keep-open` | tắt | Giữ trình duyệt mở sau khi xong (đóng cửa sổ để thoát). |
| `--inbox-url URL` | `https://business.facebook.com/latest/inbox/all/` | Trang inbox cần mở. |
| `--browser PATH` | tự tìm | Chromium → Edge → Chrome (hoặc `CHROME_PATH`). |
| `--extension DIR` | `./mtinbox` | Thư mục extension. |
| `--profile DIR` | `~/.mtinbox-runner/profile` | Profile riêng của runner. |
| `--port N` | `9333` | Cổng DevTools nội bộ (chỉ nghe trên 127.0.0.1). |
| `--login-wait-min N` | `10` | Thời gian chờ đăng nhập thủ công (`0` = chờ mãi). |
| `--log-file FILE`, `--state-file FILE` | trong `~/.mtinbox-runner/` | Log (tự xoay khi > 5 MB) và trạng thái ngày. |

Xem đầy đủ bằng `node runner\mtinbox-runner.mjs --help`.

Bản `.exe` (`dist\mtinbox.exe --help`) có thêm các lựa chọn token/cookie: `--token`, `--token-file`, `--page-id`, `--cookie`, `--cookie-file`, `--graph-base`. Token/cookie không được ghi vào log/state; chỉ lưu trong `app-settings.json` khi nhập trên giao diện.

## File runner tạo ra

Tất cả nằm trong `%USERPROFILE%\.mtinbox-runner\` (không nằm trong repo):

- `profile/` — profile Chromium riêng: phiên đăng nhập Facebook + dữ liệu extension mtinbox (khách, mẫu tin, ảnh, checkpoint). **Đừng chia sẻ thư mục này** (chứa cookie phiên Facebook).
- `runner.log` — log chi tiết từng lượt/tiến độ (thêm `.old` khi log cũ > 5 MB).
- `runner-state.json` — `sentToday`, `totalSent`, ngày hiện tại, kết quả lần chạy gần nhất.
- `runner.lock` — khóa PID để không chạy 2 runner cùng profile; tự xóa khi thoát.

Checkpoint lượt gửi vẫn do extension quản lý trong `chrome.storage.local` của profile runner: dừng vì giờ nghỉ, lỗi, tắt máy hay đóng trình duyệt giữa chừng thì lần chạy sau runner tự bấm **Tiếp tục gửi N khách** để làm nốt, không gửi lại khách đã xong.

## Chạy định kỳ bằng Task Scheduler (Windows, tuỳ chọn)

Nếu muốn mỗi ngày runner tự thức dậy gửi tiếp khách mới (sau khi anh/chị đã thêm khách vào profile runner):

1. Mở **Task Scheduler** → **Create Basic Task** → lặp hằng ngày (ví dụ 08:05).
2. Action **Start a program**:
   - Program: `node.exe` (ví dụ `C:\Program Files\nodejs\node.exe`)
   - Arguments: `runner\mtinbox-runner.mjs --mode hidden --cycles 0 --daily-cap 150`
   - Start in: `C:\Users\user\Desktop\Project\mess-fanpage`
3. Chỉ nên đặt Task khi đã chạy thử ổn định bằng tay; Task vẫn cần phiên đăng nhập Windows có quyền mở tiến trình đồ hoạ (headless).

## Kiểm thử

```powershell
node tests\runner.test.mjs
node tests\exe.test.mjs      # sau khi build: node build\build-exe.mjs
node tests\token.test.mjs    # gửi bằng token qua mock Graph API trên 127.0.0.1
```

Test chạy runner thật ở chế độ **hidden** trên trang inbox giả lập (không cần/không gửi gì lên Facebook): nạp extension thật, nhập backup 2 khách qua panel, tự bấm gửi, tự chuyển trang sang khách 2, kiểm tra tin gửi giữ đúng xuống dòng + dòng trống, mỗi khách bấm Gửi đúng 1 lần, không bấm Enter, trạng thái “Đã gửi”, checkpoint được xóa, `runner-state.json` đúng, đóng trình duyệt thì runner thoát mã 0.

## Giới hạn đã biết

- **Chưa test trên Facebook thật** — chỉ test trên mock. Nếu Facebook chặn headless hoặc bắt xác minh, dùng `--mode visible` và đăng nhập lại thủ công.
- Timer của tab ẩn có thể bị Chrome làm chậm; các chốt thời gian của extension (~9–14 giây) có thể khiến lượt tự dừng khi mạng chậm/ảnh lớn. Khi đó tiến độ vẫn được lưu; tăng `--error-backoff-min` hoặc chạy `--mode visible`.
- Không tự vượt CAPTCHA/2FA/checkpoint, không giữ phiên nếu Facebook hết hạn.
- Khi tắt cửa sổ trình duyệt đột ngột hoặc máy mất điện, khách đang bấm Gửi nhưng chưa kịp xác nhận sẽ được extension xử lý theo checkpoint (khách vừa gửi dở có thể bị đánh dấu “Lỗi” để không gửi trùng — hãy kiểm tra thủ công).
