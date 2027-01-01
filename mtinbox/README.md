# mtinbox

Tiện ích Chrome (Manifest V3) hỗ trợ soạn tin nhanh trong hộp thư Messenger / Meta Business Suite. **Mặc định không gọi API nội bộ Facebook, không đọc cookie, không sửa header, không chạy nền.** Mọi tin đều đi qua nút Gửi của chính trang Facebook, theo thao tác mở của bạn: từng khách (**Điền & gửi**) hoặc một lượt tự động có giới hạn (**Tự động gửi … khách**). Ngoài ra có chế độ **Gửi bằng token Facebook (Graph API)** do bạn chủ động dán token Page — xem mục riêng bên dưới.

## Cách hoạt động

- Chạy trực tiếp trên trang inbox (`business.facebook.com`, `facebook.com`, `web.facebook.com`).
- Hộp thoại **chỉ hiện khi bạn bấm biểu tượng mtinbox trên thanh công cụ trình duyệt**; bấm lần nữa để ẩn. Tab inbox mở từ trước khi cài/reload extension vẫn dùng được — extension tự chèn vào tab khi bạn bấm biểu tượng.
- Bạn dán danh sách khách (mỗi dòng: `Tên | Link hội thoại | Ghi chú`), hoặc bấm **Quét hội thoại** để lấy khách đang có trong inbox, hoặc **Nhập file (.json)** đã xuất từ mtinbox.
- Chọn mẫu tin, dùng `{full_name}` để chèn tên khách. Có thể **chèn tối đa 5 ảnh** (PNG/JPG/WEBP/GIF, ≤ 5 MB/ảnh) để gửi kèm tin nhắn. Mẫu tin nhiều dòng (xuống dòng bằng Enter) được chèn vào ô soạn bằng đúng đường phím **Shift+Enter** của trình soạn Facebook (không bao giờ bấm Enter gửi), không phải ký tự `\n` thô, nên tin gửi đi giữ đúng các dòng như trong ô soạn; extension kiểm tra lại số dòng ngay trước khi bấm Gửi. Cạnh chữ **mtinbox** trong panel có số phiên bản đang chạy (vd `v0.7.0`) — nếu thấy số cũ, hãy reload extension rồi tải lại trang inbox.
- Bấm **Điền & gửi**: extension điền nội dung (và đính kèm ảnh nếu có) vào ô chat của Facebook rồi bấm nút Gửi của trang **đúng một lần cho khách đang mở**. Với tin có ảnh, extension chỉ bấm Gửi khi **đủ số ảnh, không còn ảnh nào đang tải và nút Gửi của trang đang bật**; kiểm tra lại ngay sát lúc bấm. Thiếu ảnh hoặc ảnh chưa tải xong (quá ~9 giây) → **không gửi**, chỉ điền chữ (nếu có) và báo rõ.
- Bấm **Chỉ điền vào ô chat** nếu bạn muốn tự kiểm tra rồi tự bấm Gửi/Enter.
- Sau khi tin thật sự đi (ô chat trống, và với tin có ảnh là dãy ảnh đính kèm cũng biến mất), extension đánh dấu khách là “Đã gửi” và có thể tự mở hội thoại khách tiếp theo (nếu bạn bật tuỳ chọn). Với tin có ảnh, extension chỉ bấm Gửi **một lần**, không bấm Enter thay thế và không bấm lần hai để tránh gửi trùng.

- Hoặc bấm **Tự động gửi N khách** (mục “Tự động gửi lần lượt”): sau khi bạn xác nhận, extension tự mở từng khách chờ gửi, kiểm tra đúng tên hội thoại + ô chat trống, đính ảnh, điền tin, bấm Gửi **đúng một lần cho mỗi khách**, chờ xác nhận tin đã đi, đánh dấu “Đã gửi”, nghỉ giữa các tin rồi mới sang khách kế. Có nút **Dừng tự động** và tự dừng ngay khi có bất thường (xem mục riêng bên dưới).

> Extension không chạy nền và không tự gửi khi bạn chưa bấm. Mỗi lượt tự động đều do bạn bấm bắt đầu, có xác nhận, có giới hạn số khách mỗi lượt, có thời gian nghỉ giữa các tin và có nút dừng.

## Gửi bằng token Facebook (Graph API)

Mục **Gửi bằng token Facebook (Graph API)** trong tab **Soạn tin** gửi tin trực tiếp qua Graph API bằng token Page do bạn dán vào — **không cần tạo Meta app**, không mở hội thoại.

- Dán **token Page** (`EAAB...`, hoặc user token) → bấm **Lưu token** → bấm **Kiểm tra token** (gọi `/me` để xác nhận token hợp lệ) hoặc **Lấy danh sách Page** → chọn Page có thể gửi trong danh sách xổ xuống (gọi `/me/accounts`; nếu là page token thì tự lấy Page của token). Có thể điền **Page ID** thủ công (trống = lấy từ token). Nút **Hiện/Ẩn** để xem token, **Xoá token** để xoá khỏi máy.
- Mỗi khách gửi bằng token cần có **`"psid"`** (ID số của khách, 5–20 chữ số) trong backup JSON / danh sách khách. Khách không có `psid` sẽ bị bỏ qua.
- Bấm **Gửi bằng token N khách** (hoặc **Tiếp tục gửi token** nếu có lượt dở) → hộp thoại xác nhận → extension gửi lần lượt theo mẫu tin (giữ nguyên xuống dòng) cho khách “Chờ gửi”. Mỗi lượt có **nghỉ giữa các tin**, **tối đa mỗi lượt**, nút **Dừng gửi token** (dừng sau khách hiện tại), tự lưu checkpoint để làm tiếp, và nút **Bắt đầu lượt mới** để bỏ tiến độ đã lưu.
- **Tối đa 1 ảnh mỗi tin** ở chế độ token: ảnh được upload trước (`message_attachments`), rồi gửi kèm `attachment_id` trong cùng tin với chữ. Có > 1 ảnh thì nút gửi token bị tắt (dùng luồng DOM qua trang nếu cần nhiều ảnh).
- **Tự dừng an toàn**: token sai/hết hạn (mã 190/102), bị giới hạn tần suất (mã 4/17/32/613/80001/80004) hoặc mất mạng → dừng ngay, **giữ nguyên khách “Chờ gửi”** và checkpoint để thử lại sau. Lỗi riêng của một khách (ví dụ upload ảnh lỗi) → đánh dấu khách đó “Lỗi”, không tự gửi lại, và dừng lượt.
- **Bảo mật**: token chỉ lưu trong `chrome.storage.local` của trình duyệt (khóa `mtinbox_token_v1`, checkpoint `mtinbox_token_batch_v1`), **không ghi vào log, state, CSV, backup hay nội dung tin nhắn**; giao diện chỉ hiện token dạng che (`EAAB••••0XYZ`). Token/cookie không được tự động gửi đi đâu ngoài `graph.facebook.com` (hoặc địa chỉ test đặt qua `mtinbox_graph_base_v1`).
- Khi chưa lưu token, mọi thứ hoạt động như cũ qua nút Gửi của trang (luồng DOM).

## Cài đặt (Chrome / Edge)

1. Mở `chrome://extensions` (hoặc `edge://extensions`).
2. Bật **Developer mode**.
3. Chọn **Load unpacked**.
4. Chọn thư mục `mtinbox/` trong project này.

## Sử dụng nhanh

1. Mở hộp thư fanpage (Meta Business Suite / Messenger).
2. Chọn thư mục **Tất cả tin nhắn** (All messages) để cột hội thoại bên trái hiện đầy đủ nhất.
3. Bấm biểu tượng **mtinbox** trên thanh công cụ trình duyệt để mở/ẩn panel (nhớ ghim biểu tượng ra thanh công cụ nếu chưa thấy). Panel chỉ mở khi bấm biểu tượng, không tự bật và không còn nút nổi trên trang.
4. Tab **Khách** → bấm **Quét hội thoại**: extension tự cuộn cột hội thoại bên trái, lấy tên + ảnh đại diện + link (nếu có) của tất cả hội thoại đã tải, bỏ qua khách đã có trong danh sách. Có thể bấm **Dừng quét** giữa chừng. Hoặc dán danh sách thủ công / bấm “Lấy khách đang mở”.
5. Tab **Soạn tin**: nhập mẫu tin, kiểm tra phần xem trước. Muốn gửi kèm ảnh: ở mục **Chèn hình ảnh** bấm **+ Chèn ảnh** để chọn từ máy hoặc dán ảnh (**Ctrl+V**) ngay trong panel; ảnh hiện thành ô thu nhỏ, bấm **×** để bỏ từng ảnh hoặc **Bỏ hết ảnh**. Ảnh được giữ lại cho tới khi bạn bỏ, kể cả khi tự động mở khách kế tiếp.
6. Gửi từng khách: mở đúng hội thoại khách rồi bấm **Điền & gửi** (có ảnh thì extension chờ ảnh tải xong, đủ số ảnh mới gửi) hoặc **Chỉ điền vào ô chat** nếu muốn tự kiểm tra. Gửi xong, nếu bật “Tự mở hội thoại của khách kế tiếp”, extension tự mở khách tiếp theo trong hàng đợi để anh bấm tiếp. Gửi nhiều khách trong một lượt: dùng mục **Tự động gửi lần lượt** ngay dưới nút (xem mục “Tự động gửi lần lượt” bên dưới).
7. Tab **Khách** (hoặc **Kết quả**) → **Xuất file (.json)** để sao lưu danh sách khách + mẫu tin + ảnh đính kèm; **Nhập file (.json)** để đưa file đó trở lại (kể cả sau khi gỡ/cài lại extension hoặc trên máy khác). Cần bảng tính thì dùng **Xuất CSV** ở tab Kết quả (CSV chỉ có tên/link/trạng thái/ghi chú, không nhập lại được).
8. Tab **Kết quả**: xem tiến độ, sao chép danh sách đã gửi, xuất CSV hoặc xuất file .json.

## Quét toàn bộ khách hàng đang có trong inbox

- Nút **Quét hội thoại** tự động cuộn danh sách bên trái cho tới khi không tải thêm hội thoại mới, nên gom được các hội thoại Facebook chỉ tải dần (lazy-load) thay vì chỉ những dòng đang thấy trên màn hình.
- Hoạt động với cả hai kiểu giao diện: Messenger web (mỗi hội thoại là một link) và **Meta Business Suite** (mỗi hội thoại là một dòng bấm được, không có link riêng). Với dòng không có link, extension lưu vị trí dòng và khi bấm mở khách sẽ tự cuộn tới rồi bấm đúng dòng đó.
- **Ảnh đại diện**: extension lấy ảnh đang hiển thị của từng dòng hội thoại lúc quét và hiện trong danh sách khách / kết quả. Nếu Facebook không trả ảnh, ảnh hết hạn hoặc dòng chưa tải ảnh, panel hiện chữ cái đầu của tên thay thế.
- Khách nằm ở thư mục khác (**Lưu trữ**, **Spam**, **Tin nhắn chờ**…): mở thư mục đó rồi bấm **Quét hội thoại** thêm lần nữa; khách trùng sẽ tự bỏ qua.
- Chỉ quét được những hội thoại **đã tồn tại trong inbox**. Khách chưa từng nhắn tin cho page sẽ không xuất hiện trong inbox — muốn nhắn trước cho họ cần dùng API chính thức của Meta hoặc để họ nhắn tin trước.
- Việc quét **không gửi tin**. Sau khi quét, anh có thể gửi từng khách bằng **Điền & gửi** hoặc gửi lần lượt bằng **Tự động gửi … khách**; Facebook có thể chặn gửi nếu hội thoại đã quá cửa sổ 24h hoặc không đủ điều kiện nhắn tin.
- Nếu Facebook đổi giao diện quá nhiều khiến không nhận diện được dòng hội thoại, extension sẽ báo; khi đó dùng cách thủ công (dán danh sách hoặc “Lấy khách đang mở”). Với khách không có link, nếu danh sách bị ảo hoá và có nhiều khách trùng tên, việc mở đúng dòng có thể sai người — nên kiểm tra tên trên đầu hội thoại trước khi gửi.

## Quét hội thoại (Meta Business Suite)

- Extension cuộn hết danh sách một lượt để nạp đủ các nhóm hội thoại ẩn (lazy-load), sau đó **quét lại một lượt kiểm tra** để thay các tên tạm như “Người dùng Facebook” / “Messenger User” mà Facebook hiển thị trong lúc dòng vừa được tải lại bằng tên thật. Đã kiểm chứng trên inbox thật với 221 hội thoại trong thư mục “Tất cả tin nhắn”: lần quét đầu ~90 giây (218 ảnh đại diện + 3 hội thoại không có ảnh dùng chữ cái đầu), quét lại ~1 phút và không thêm khách trùng. Máy/mạng chậm hơn có thể lâu hơn (tối đa 9 phút/lần, có nút **Dừng quét**).
- Mỗi hội thoại được nhận theo mã liên hệ (`data-maiba-contact-id`) mà trang hiển thị trên dòng, nên quét lại không bị nhân đôi và tên thật sẽ thay cho tên tạm. Các nút hành động trên dòng (Tiếp nhận, gắn dấu sao, link `#`) không bị nhầm thành link hội thoại.
- Khi quét xong, danh sách tự cuộn về vị trí cũ. Thấy dòng nào còn tên chưa đúng, anh có thể sửa tên ngay trong tab Khách.
- Vài hội thoại thật sự không có tên (Facebook hiển thị “Người dùng Facebook” / “Messenger User”) vẫn được giữ trong danh sách với tên đó và ảnh chữ cái đầu; trước khi gửi anh kiểm tra tên hội thoại đang mở giúp em.

## Xuất / nhập file (.json)

- **Xuất file (.json)** tải về `mtinbox-du-lieu-YYYY-MM-DD.json`, gồm: danh sách khách (tên, link, ghi chú, ảnh đại diện, vị trí dòng đã quét `locator` + mã liên hệ, trạng thái, giờ gửi), mẫu tin và ảnh đính kèm.
- **Nhập file (.json)** (tab Khách): khách mới được thêm vào; khách đã có được ghép theo mã liên hệ / link / vị trí dòng / tên nên **không bị nhân đôi**. Thông tin còn thiếu (ảnh, vị trí dòng, ghi chú) được bổ sung; trạng thái chỉ đi tới (khách đang “Chờ gửi” có thể nhận “Đã gửi”/“Bỏ qua” từ file, còn khách đang “Đã gửi” **không bị hạ về** “Chờ gửi” khi nhập lại file cũ). Mẫu tin và ảnh đính kèm trong file chỉ được khôi phục khi trong panel đang trống.
- File sai định dạng / không phải của mtinbox bị từ chối và danh sách hiện tại giữ nguyên.
- Dung lượng: tối đa 5 ảnh × 5 MB mỗi ảnh; file backup giới hạn 60 MB.

## Hình ảnh đính kèm

- Vào tab **Soạn tin** → mục **Chèn hình ảnh** → **+ Chèn ảnh** (chọn một hoặc nhiều ảnh PNG/JPG/WEBP/GIF, tối đa 5 ảnh, mỗi ảnh ≤ 5 MB) hoặc dán ảnh bằng **Ctrl+V** khi đang ở panel.
- Ảnh được đính kèm vào ô chat của Facebook giống như khi bạn dán ảnh vào ô chat (một sự kiện dán/drop ảnh bình thường trên trang). Extension chờ đến khi **đủ số ảnh** và không còn ảnh nào đang tải rồi mới điền chữ. Trên Meta Business Suite thật, lúc ảnh đang tải thì chip ảnh có progressbar “Đang tải” và nút Gửi của trang bị khoá (`aria-disabled="true"`); tải xong thì progressbar mất và nút Gửi bật lại — extension dựa vào đúng các dấu hiệu đó, kiểm tra 2 lần liên tiếp, tối đa ~9 giây.
- Trước khi bấm Gửi, extension **kiểm tra lại lần nữa**: đúng số ảnh đã chọn, không ảnh nào đang tải, nút Gửi của trang đang bật. Chỉ khi tất cả đều đạt mới bấm nút Gửi **đúng một lần** (không bấm Enter thay thế, không bấm lần hai để tránh gửi trùng).
- Nếu thiếu ảnh (ví dụ trang chỉ nhận 1/2 ảnh), ảnh chưa tải xong sau ~9 giây, hoặc ảnh vừa thay đổi ngay trước lúc gửi: extension **không gửi**, điền chữ (nếu có) và báo rõ (“Chỉ thấy 1/2 ảnh…” / “Ảnh có thể chưa tải xong…” / “Ảnh vừa thay đổi…”). Nếu đã bấm Gửi mà chưa xác nhận được tin đã đi, extension không bấm lại mà báo bạn xem lại trong Facebook và tiếp tục theo dõi để tự đánh dấu khi tin đi.
- Muốn tự tay gửi: bấm **Chỉ điền vào ô chat**, kiểm tra ảnh + chữ rồi bấm Enter/Gửi. Gửi xong extension vẫn tự đánh dấu “Đã gửi” (ô chat trống, hoặc với tin chỉ có ảnh là khi dãy ảnh đính kèm biến mất).
- Nếu để trống nội dung chữ, extension gửi chỉ với ảnh đính kèm (cùng các điều kiện an toàn như trên).
- Ảnh được lưu cục bộ (chrome.storage.local, đã xin quyền `unlimitedStorage`) và nằm trong file `.json` xuất ra.
- Giới hạn của Facebook có thể thay đổi (ví dụ dung lượng/định dạng ảnh, số ảnh mỗi tin); nếu trang báo lỗi khi gửi ảnh, anh gửi thủ công hoặc bỏ bớt ảnh.

## Tự động gửi lần lượt (một lần bấm cho nhiều khách)

Mục **Tự động gửi lần lượt** nằm trong tab **Soạn tin**, ngay dưới nút “Điền & gửi”. Đây là cách gửi cùng một mẫu tin (kèm ảnh nếu có) cho nhiều khách mà không phải bấm “Điền & gửi” cho từng người.

**Thiết lập**

- **Nghỉ giữa mỗi tin (giây)**: mặc định 6 giây, tối thiểu 3, tối đa 300.
- **Tối đa mỗi lượt (0 = tất cả)**: mặc định 30 khách; đặt 0 nếu muốn gửi hết những khách đang chờ.
- Nút **Tự động gửi N khách** chỉ bật khi có khách “Chờ gửi” mở tự động được: khách đã quét (có vị trí dòng trong danh sách hội thoại) hoặc có link hội thoại, và có tên rõ ràng (bỏ qua tên tạm như “Người dùng Facebook” / “Messenger User”). Số N là số khách lượt này sẽ gửi.
- Bấm nút → trình duyệt hỏi xác nhận (số khách, có ảnh hay không, thời gian nghỉ). Bấm OK để bắt đầu; Hủy thì không làm gì.

**Mỗi khách, extension làm lần lượt**

1. Mở đúng hội thoại: khách đã quét thì tự cuộn tới và bấm đúng dòng trong danh sách bên trái; khách có link thì mở link hội thoại (trang chuyển sang hội thoại mới và lượt gửi tự tiếp tục ở trang đó).
2. Chờ tới khi tên hội thoại đang mở khớp với tên khách (giữ ổn định ~0,5 giây) và có ô chat; tối đa ~14 giây.
3. Yêu cầu ô chat đang **trống hoàn toàn** (không có chữ nháp, không có ảnh cũ) — nếu không, dừng ngay.
4. Đính ảnh (nếu có) và chờ **đủ số ảnh + ảnh tải xong** (không còn progressbar, nút Gửi của trang bật, kiểm tra 2 lần liên tiếp; tối đa ~9 giây). Thiếu ảnh hoặc ảnh chưa xong → dừng, không điền chữ, không gửi.
5. Điền nội dung mẫu, thay `{full_name}` bằng tên khách; mỗi dòng được chèn riêng bằng đường phím **Shift+Enter** của trình soạn (không dùng Enter gửi) để tin gửi đi giữ nguyên các dòng như trong ô soạn.
6. Kiểm tra lại ngay trước lúc gửi: vẫn đúng tên hội thoại, ảnh vẫn đủ và sẵn sàng, chữ vẫn còn đúng (kể cả đủ số dòng), nút Gửi của trang đang bật.
7. Bấm nút Gửi của trang **đúng một lần** (không dùng Enter, không bấm lần hai).
8. Chờ xác nhận tin đã đi (ô chat trống và dãy ảnh đính kèm biến mất, giữ 2 lần kiểm tra liên tiếp; tối đa ~9 giây). Xong → đánh dấu khách “Đã gửi”.
9. Nghỉ đúng số giây đã đặt (có đếm ngược, bấm **Dừng tự động** được bất cứ lúc nào) rồi sang khách kế tiếp.

**Tự dừng và báo rõ khi có bất thường** (khách đang dở vẫn giữ “Chờ gửi”, không bao giờ bấm Gửi lần hai):

- Không thấy dòng hội thoại của khách trong danh sách bên trái.
- Sau ~14 giây tên hội thoại đang mở vẫn không khớp tên khách (hoặc vừa chuyển sang tên khác ngay trước lúc gửi) → dừng để tránh gửi nhầm.
- Ô chat của khách đang có sẵn nội dung hoặc ảnh.
- Không đính kèm được ảnh / chỉ thấy thiếu ảnh / ảnh chưa tải xong sau ~9 giây.
- Không điền được chữ, chữ trong ô chat không còn đúng mẫu (kể cả thiếu dòng), hoặc nút Gửi của trang chưa bật.
- Đã bấm Gửi nhưng sau ~9 giây chưa xác nhận được tin đã đi: extension dừng, **không bấm lần hai, không bấm Enter**, giữ nguyên bản nháp để anh xem lại trong Facebook. Khách này được đánh dấu **“Lỗi”** (không còn “Chờ gửi”) để lần **Tiếp tục gửi** sau không bao giờ tự gửi lại; anh kiểm tra trong Facebook, nếu tin đã đi thì bấm biểu tượng trạng thái để chuyển sang “Đã gửi”.
- Bấm **Dừng tự động** giữa chừng: nếu chưa bấm Gửi cho khách hiện tại thì dừng ngay (bản nháp đang điền dở, nếu có, được giữ lại để anh xem/xóa); nếu đã bấm Gửi rồi thì chờ xác nhận rồi mới dừng.

**Lưu tiến độ & tiếp tục gửi**

- Tiến độ lượt gửi được lưu tự động sau mỗi khách (vào `chrome.storage.local`, nên vẫn còn khi bấm **Dừng tự động**, khi gặp lỗi, khi tải lại trang, đóng tab hoặc tắt/mở trình duyệt).
- Khi dừng giữa chừng, mục “Tự động gửi lần lượt” hiện: *“Lượt trước đã gửi X/Y khách, còn N khách trong lượt”*, nút chính đổi thành **Tiếp tục gửi N khách** và có thêm nút **Bắt đầu lượt mới**.
- Bấm **Tiếp tục gửi N khách** → xác nhận: extension chỉ gửi nốt đúng N khách còn lại của lượt đã lưu, theo thứ tự cũ, **không gửi lại khách đã xong**. Anh có thể sửa mẫu tin / ảnh trước khi bấm tiếp — nội dung mới sẽ được dùng cho các khách còn lại (ví dụ sửa mẫu nhiều dòng rồi tiếp tục).
- **Bắt đầu lượt mới** bỏ tiến độ đã lưu và lập lượt mới theo số khách “Chờ gửi” hiện có + “Tối đa mỗi lượt” (nút **Tiếp tục gửi** giữ nguyên kế hoạch cũ nên không bị giới hạn lại bởi “Tối đa mỗi lượt”).
- Lượt đã xong kế hoạch (gửi hết N khách) thì tiến độ đã lưu tự xóa; khách “Chờ gửi” còn lại (ngoài lượt) vẫn có thể bắt đầu lượt mới.
- Khách gặp lỗi **trước khi bấm Gửi** (ví dụ ô chat có sẵn nội dung, thiếu ảnh, sai tên hội thoại) vẫn ở trạng thái “Chờ gửi” và nằm trong phần còn lại — sau khi anh xử lý xong (xóa ô chat, kiểm tra ảnh…) bấm **Tiếp tục gửi** sẽ thử lại khách đó. Khách đã bấm Gửi nhưng chưa xác nhận được thì bị đánh dấu “Lỗi” và **không** bị tự gửi lại.
- Tải lại trang giữa lúc đang chạy: lượt tự động **không tự chạy tiếp** (trừ bước extension tự chuyển sang link hội thoại của khách kế tiếp), tiến độ còn lại vẫn được lưu và panel báo bấm **Tiếp tục gửi** để làm nốt.

**Lưu ý khi chạy**

- Trong lúc tự động gửi, các ô mẫu tin / ảnh / danh sách khách / trạng thái / nút “Điền & gửi” đều bị khoá để không thay đổi giữa chừng; anh vẫn xem được các tab, ẩn panel và bấm **Dừng tự động**.
- Giữ tab inbox luôn mở và không tự bấm sang hội thoại khác trong lúc chạy. Tải lại trang giữa lúc đang chạy sẽ hủy lượt tự động (trừ bước tự chuyển sang link hội thoại của khách kế tiếp) nhưng vẫn giữ tiến độ đã lưu để anh tiếp tục.
- Khi xong: báo “Đã gửi tự động xong N khách”; nếu còn khách chờ gửi thì bấm **Tự động gửi** lần nữa (hoặc **Tiếp tục gửi** nếu đang có lượt dở) để gửi tiếp.
- **Đã kiểm thử trên trang giả lập** (tự mở từng dòng Business Suite, đính 2 ảnh, điền tên từng khách, bấm Gửi đúng 1 lần/khách, dừng khi tiêu đề không khớp, dừng khi thiếu ảnh, dừng khi trang không phản hồi, dừng giữa lúc nghỉ, và khách có link tự chuyển trang rồi gửi tiếp). **Chưa chạy thử gửi tự động trên inbox thật** để tránh gửi nhầm/gửi trùng vào khách thật. Anh nên thử với **1–2 khách** trước (đặt “Tối đa mỗi lượt” = 1 hoặc 2), để thời gian nghỉ thoải mái (≥ 6–10 giây), rồi tăng dần.
- Facebook có thể giới hạn tần suất hoặc chặn gửi (hội thoại quá 24h, khách chặn page, nội dung bị đánh dấu spam…). Nếu trang không gửi được, extension sẽ dừng ở khách đó; anh xử lý tay rồi chạy tiếp. Không nên đặt thời gian nghỉ quá ngắn hoặc gửi số lượng quá lớn trong thời gian ngắn.

## Mẫu danh sách

```text
Nguyễn Văn A | https://business.facebook.com/latest/inbox/messenger/... | khách quen
Trần Thị B | https://www.facebook.com/messages/t/...
Lê Văn C
```

## Ghi chú

- `{full_name}` lấy từ ô “Tên khách đang mở” (extension tự nhận diện tên hội thoại; bạn có thể sửa tay).
- Nếu không nhận diện được ô chat/nút gửi (Facebook đổi giao diện), extension sẽ báo và đã sao chép sẵn nội dung để bạn dán thủ công.
- **Nếu tin gửi đi vẫn mất xuống dòng**: (1) mở `chrome://extensions` → bấm **Reload** ở mtinbox (hoặc gỡ rồi Load unpacked lại), (2) tải lại trang inbox (F5), (3) bấm biểu tượng mtinbox và xem cạnh chữ *mtinbox* có đúng `v0.7.0` không. Thử **Chỉ điền vào ô chat** với 1 khách để xem ô soạn trước khi gửi. Nếu ô soạn hiển thị đúng nhiều dòng mà tin đã gửi vẫn dồn thành 1 dòng, hãy chụp lại ô soạn + tin đã gửi (và mã HTML của ô soạn nếu được) để kiểm tra tiếp — không nên tự gửi hàng loạt khi chưa xác nhận đúng.
- Dữ liệu (danh sách khách, mẫu tin, trạng thái, ảnh đính kèm) và tiến độ lượt tự động gửi đang dở lưu cục bộ trong `chrome.storage.local` của trình duyệt (`mtinbox_state_v1`, ảnh ở `mtinbox_attachments_v1`). Riêng bước tự chuyển sang link hội thoại khách kế tiếp dùng thêm `sessionStorage` của tab (`mtinbox_batch_v1`), tự xóa khi xong/dừng. “Xóa toàn bộ” danh sách khách hoặc “Đưa khách Đã gửi về Chờ gửi” sẽ xóa tiến độ lượt đã lưu. Muốn chuyển sang máy khác hoặc sao lưu dài hạn, dùng **Xuất file (.json)** (file .json không chứa tiến độ lượt đang dở).
- Tuân thủ chính sách nhắn tin của nền tảng; chỉ nhắn khách đã cho phép/đủ điều kiện theo quy định của Meta.
- Muốn chạy tự động trong trình duyệt riêng (kể cả ẩn/headless, theo giờ nghỉ & giới hạn ngày): dùng bản Windows **`dist/mtinbox.exe`** (giao diện cài đặt, nhúng sẵn extension, không cần Node.js) hoặc bản Node — xem [`../runner/README.md`](../runner/README.md). Runner chỉ điều khiển UI của extension này, không né phát hiện, không vượt CAPTCHA/2FA. Bản `.exe` v0.7.0 có thêm ô **Token/Page ID/Cookie đăng nhập** (tuỳ chọn): có token thì gửi bằng Graph API, để trống thì vẫn cần đăng nhập Facebook thủ công một lần trong profile riêng; bản Node vẫn không nhận token/cookie.
