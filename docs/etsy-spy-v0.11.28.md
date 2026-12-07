# Etsy Spy v0.11.28

## Quét và bộ lọc

- Chrome Companion vẫn là luồng chính. Badge được đọc trong buybox/urgency của listing chính; không tìm views/carts trong toàn bộ trang có recommendations và reviews.
- Title của listing là bằng chứng lọc chính; không để query trong URL hoặc ảnh minh họa phụ làm loại nhầm áo. Embroidery/embroidered vẫn luôn bị loại.
- Mở chi tiết cả listing không sale khi thẻ chưa có badge. Số mở mỗi trang có thể đặt 0–60, mặc định 10 và lưu trên trình duyệt này. Báo riêng mẫu chưa kiểm tra vì giới hạn; không gọi đây là không có nhu cầu và không tự bỏ theo dõi shop đó.
- Giữ nhịp nghỉ đang cấu hình; gặp xác minh sẽ dừng và giữ checkpoint, không vượt CAPTCHA.
- Báo riêng candidate mới/cập nhật, mẫu không thấy badge và lý do lọc gần nhất. Bộ lọc chữ không bảo đảm nhận ra logo, tên viết né hoặc mọi rủi ro bản quyền.

## Thư viện

- Mặc định 48 mẫu/trang. Có lọc theo nguồn keyword, shop, loại áo, độ mới, ngưỡng views/carts/bought và trạng thái.
- Trạng thái: Chưa xem, Đáng làm, Đã đưa vào queue, Lưu trữ, Bỏ qua. Bỏ qua giữ bản ghi và ngăn nhập lại khi quét; chọn bộ lọc Bỏ qua/Tất cả rồi Khôi phục để dùng lại. Khôi phục vẫn phải qua bộ lọc hiện tại.
- Nút lưu bộ lọc chuyển mẫu không phù hợp vào Lưu trữ, không xóa listing. Không tự làm sạch thư viện khi khởi động server. Hành vi tự bỏ theo dõi shop rỗng vẫn theo setting cũ; ghim ★ để giữ shop.
- Ghi chú và nhiều keyword nguồn được giữ khi cập nhật. Cập nhật riêng mẫu đã tick hoặc mẫu quá hạn 7 ngày, giữ đúng tập đầu vào khi khôi phục job.
- Badge thiếu ở lần kiểm tra mới không được hiểu là 0. Số cũ giữ lại và ghi là “lần thấy”, kèm mốc quan sát; không giả làm số mới.

## Keyword Explorer

- Mở panel thu gọn, nhập 1–20 cụm gốc.
- “Gợi ý từ thư viện”: lấy query nguồn/cụm title có sẵn, không mở Etsy. Nhãn này không có nghĩa là khách đã tìm cụm đó.
- “Khám phá Related Searches”: mở đúng trang search Etsy cho mỗi cụm và đọc vùng Related Searches thật, tối đa 20 gợi ý/nguồn, chỉ một tầng. Không lấy Expand your interests, phân trang hay lịch sử tìm kiếm. Nếu Etsy không trả vùng này, kết quả là 0, không tự bịa gợi ý.
- Cache 24 giờ, có lựa chọn đọc lại. Thư viện keyword lưu bền vững cùng nguồn, cụm gốc, lần quan sát, trạng thái, lần quét và số candidate mới từ lần quét hoàn tất. Không gọi Gemini, không có search volume giả.
- Tick một keyword để điền ô quét hoặc nhiều keyword để thêm vào bản nháp lịch. Phải bấm chạy/lưu lịch theo luồng có sẵn; không tự chạy những từ khám phá được.
- Dùng chung khóa job Etsy, worker, nhịp nghỉ, Dừng/Tiếp tục. Không chạy đua với scan/schedule đang hoạt động.

## Dữ liệu và cập nhật

Dữ liệu cũ giữ tại `%LOCALAPPDATA%\IdeaRadar\etsy-spy`. Keyword mới nằm trong `keyword-library.json`. Backup trước nâng cấp nằm trong `backups\etsy-upgrade-20261115`. Không phục hồi backup đè thư viện đang dùng trừ khi thật sự cần.

Reload Companion v0.11.28 từ folder Desktop hiện có, rồi refresh Idea Radar. Không có quyền mới. Các panel mới dùng được sau refresh; phần trích xuất mới cần Reload Companion.
