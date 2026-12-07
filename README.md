# POD Candidate Engine

Merch Spy mặc định quét **Chrome hiện tại qua Companion v0.11.28**, dùng cho Keyword, Search URL và Related. Cho phép truy cập `www.amazon.com` khi cập nhật extension. Có cửa sổ worker Chrome riêng trong cùng profile, mặc định không lấy focus; nút **Mở cửa sổ Chrome quét Amazon** đưa cửa sổ đó ra trước khi cần. Ưu tiên đọc PDP đã mở theo ASIN, không điều hướng/đóng tab của người dùng. Tiến độ lưu riêng theo phiên; **Dừng quét** đóng worker, giữ ứng viên đã thu thập và checkpoint, **Tiếp tục quét Chrome** nối phần chưa xong. Không tự vượt CAPTCHA/Continue shopping hay tự chuyển trình duyệt. **Edge · dự phòng thủ công** chỉ chạy khi bạn chọn rõ và không có lượt Chrome đang dở. Query/sort/profile, lọc Merch/brand và exact-title B/C vẫn được áp dụng, không gọi AI.

Etsy Spy v0.11.28: badge sản phẩm chính, bộ lọc thống nhất, thư viện phân trang/trạng thái/ghi chú/khôi phục, ghim shop và Keyword Explorer không dùng AI. Xem [hướng dẫn Etsy Spy](docs/etsy-spy-v0.11.28.md).

## Khởi động như một ứng dụng

Mở thư mục `Idea Radar Control` và double-click:

- `1. Start Idea Radar.cmd` — khởi động server và mở trình duyệt.
- `2. Stop Idea Radar.cmd` — đóng server, không xóa dữ liệu.
- `3. Restart Idea Radar.cmd` — dùng sau khi cập nhật hoặc khi cần nạp lại tool.
- `4. Open Idea Radar.cmd` — mở giao diện; tự khởi động nếu server đang tắt.
- `5. Status Idea Radar.cmd` — xem trạng thái, PID và vị trí log.

Cũng có thể double-click `START IDEA RADAR.cmd` ngay ở thư mục gốc. Không cần chạy PowerShell hoặc `npm start` thủ công.

## Giao diện web

Chạy `npm start`, sau đó mở `http://localhost:8787`. Giao diện **Idea Radar** gồm:

- Query builder Amazon US dùng profile Merch by Amazon Standard T-Shirt: `fashion-novelty`, browse node `12035955011`, seller filter `p_6:ATVPDKIKX0DER`, ưu tiên `hidden-keywords` và ZIP tham chiếu `10001`.
- UK/DE hiện vẫn là query marketplace tổng quát; chưa áp dụng profile Merch US.
- Bốn loại đầu vào: keyword, search-result URL, product URL và image URL.
- Candidate Pool nhận danh sách URL, chuẩn hóa, deduplicate và giữ tín hiệu marketplace.
- Candidate Board cho phép chọn hoặc loại thủ công rồi đưa thẳng vào Redesign Auto/Style.

Query builder chỉ tạo kế hoạch và URL truy vấn. Việc tự động thu thập listing thật sẽ đi qua `searchProvider`/`pageExtractor`, tránh gắn chặt engine vào một marketplace hoặc kỹ thuật scraping cụ thể.

## Thu thập refs tự động

Nút **Tìm refs tự động** gọi `POST /v1/marketplace/collect`. Node khởi chạy Python/Selenium worker trong `collector/amazon_merch_collector.py`, mở Edge, đặt location US ZIP 10001 và thu thập tối đa 6 query variations. Product profile mặc định T-Shirt; hỗ trợ thêm Long Sleeve, Sweatshirt, Hoodie, V-Neck, Raglan, Tank Top, Popsocket, Case, Throw Pillow và Tote Bag. Query, category và bộ lọc title lấy từ catalog chung `src/marketplace/product-profiles.json`; phụ kiện không bị khóa vào category quần áo. Bỏ sponsored cards, lọc relevance và deduplicate theo ASIN; giữ thứ tự Sort của Amazon.

**Cách lấy candidates → Sản phẩm liên quan:** ô số lượng đổi thành **Số listing nguồn mong muốn** (1–100, không cố định 10). Keyword tìm tối đa N listing nguồn thực tế trong số trang đã chọn, vẫn bỏ Sponsored ở trang tìm kiếm. Tool mở từng trang sản phẩm và khai thác một tầng: ưu tiên `Products related to this item`, nếu không có thì nhận nhãn tương đương `Deals on related products` hoặc `Related products with free delivery`. Chỉ chọn **một** dãy cho mỗi nguồn, đọc tối đa 8 vị trí đầu (không phải 8 cho mỗi dãy), **cho phép Sponsored tại riêng dãy related này**. ASIN được giải mã từ URL đích trong link quảng cáo, sau đó mở URL `/dp/ASIN` trực tiếp, không bấm link quảng cáo. Gom tối đa 8×N mục trước khi lọc, không dừng khi số candidate con bằng N và không dùng listing nguồn làm candidate. Không loại chỉ vì caption card bị cắt: xác minh title đầy đủ, loại sản phẩm đã chọn và bằng chứng Merch của **sản phẩm chính** trên PDP, rồi áp dụng profile cho sản phẩm con. Lọc ASIN trùng toàn lượt, brand/bản quyền trên title + brand; các sản phẩm được cấp phép (ví dụ My Little Pony, Toyota) vẫn bị loại dù là áo Merch. Mỗi candidate lưu ASIN nguồn, vị trí related và dấu Sponsored. Lý do chấp nhận/loại từng vị trí được lưu trong `result.run.collectionAudit` của phiên. Không dùng AI/token và không bảo đảm nhận ra logo/nhân vật hoặc nhãn hiệu viết né tên. Không lấy các dãy `More products with this design`, `Customers also viewed` hay quảng cáo rời để bù số lượng.

**Output Review khi chạy dài:** phân trang 24 ảnh, chỉ tải thumbnail 400×480 (Pillow, tối đa 2 tác vụ tạo preview đồng thời, cache có giới hạn). PNG gốc, tải tất cả các trang và Excel không bị giảm chất lượng/giới hạn theo trang. Các checkpoint giữ lại thẻ/ảnh cũ khi nội dung không đổi, không dựng lại toàn bộ ảnh mỗi giây. Request đọc trạng thái có timeout và luồng đối soát độc lập; quay lại tab/online sẽ đồng bộ ngay. Khi mất kết nối giữ nguyên kết quả đã có. Nút **Đồng bộ lại output** dựng lại vùng review và đọc trạng thái mới, không gửi lại job design hay dùng credit.

Nếu Amazon hiển thị CAPTCHA hoặc Continue Shopping, hoàn thành xác minh trong cửa sổ Edge. Worker chờ tối đa 90 giây và trả trạng thái `BLOCKED` rõ ràng nếu chưa thể tiếp tục.

## Etsy Spy

Tab **Etsy Spy** nhận một keyword rộng (ví dụ `christmas shirt`) và tự chạy quy trình cố định:

1. Đọc 3 trang kết quả Etsy đầu tiên, ghi nhận tên/link shop và loại shop trùng.
2. Chỉ đưa shop vào danh sách theo dõi khi shop tạo được ít nhất một ứng viên hợp lệ. Shop đã theo dõi nhưng không còn ứng viên sau một lượt quét hoàn chỉnh sẽ tự bị loại; lỗi tải trang/CAPTCHA không làm shop bị loại nhầm. Dữ liệu được lưu bền vững trong `%LOCALAPPDATA%\IdeaRadar\etsy-spy\library.json`.
3. Mở tối đa 3 trang đầu của từng shop với `sort_order=date_desc` (Most Recent).
4. Giữ listing có tín hiệu `views in last 24 hours` hoặc `people have this in their cart`/`In ... carts`. Với card đang sale, worker mở trang chi tiết để đọc tín hiệu bị ẩn; listing không có tín hiệu sẽ bị bỏ qua.
5. Chạy bộ lọc deterministic trên title, alt ảnh và URL trước khi lưu. Thư viện IP/rủi ro được xây từ title thực tế; blacklist loại sản phẩm sai loại; whitelist áo yêu cầu listing có tín hiệu như shirt, tee, sweatshirt, hoodie hoặc crewneck. Vì vậy sản phẩm lạ mới vẫn bị loại dù chưa có trong blacklist. Các danh sách có thể chỉnh và lưu trong **Bộ lọc theo dõi & listing** mà không dùng AI/token.
6. Lưu ảnh `il_fullxfull`, title, shop, link listing, views/carts và trạng thái sale vào thư viện ngay khi tìm được.

Hai luồng cập nhật được tách biệt:

- **Cập nhật toàn bộ shop đã theo dõi** quét lại ba trang Most Recent của từng shop và có thể tìm thêm listing mới.
- **Rà soát ứng viên hiện có** chỉ mở lại đúng URL của các listing đang nằm trong thư viện, cập nhật title, ảnh, rating/review và tín hiệu views/carts; không đọc trang shop và không thêm listing mới. Lỗi tải tạm thời giữ nguyên dữ liệu cũ. Mỗi thẻ hiển thị mốc **Cập nhật** gần nhất và trạng thái lần kiểm tra nếu bị lỗi.

Thư viện cho phép lọc, tick hàng loạt, xóa listing, ngừng theo dõi shop, đưa mẫu vào Candidate Board hoặc đưa thẳng vào Queue **Redesign Auto/Style**. Worker mở Edge để có thể xử lý trang Etsy thật; nếu gặp CAPTCHA, lượt quét chuyển thành `BLOCKED` nhưng dữ liệu đã thu thập trước đó vẫn được giữ.

API chính:

```text
GET    /v1/etsy/library
PUT    /v1/etsy/filters
POST   /v1/etsy/jobs
GET    /v1/etsy/jobs/latest
GET    /v1/etsy/jobs/:id
DELETE /v1/etsy/jobs/:id
POST   /v1/etsy/candidates
DELETE /v1/etsy/library/listings
DELETE /v1/etsy/library/shops
```

## Gemini cho Template Series

Mở **Gemini cho Template Series** trong giao diện để lưu tối đa 5 API key cho chức năng nhận diện yếu tố bắt buộc giữ. Model mặc định là `gemini-2.5-flash-lite`. Các key được Windows DPAPI mã hóa theo tài khoản Windows hiện tại và lưu trong `%LOCALAPPDATA%\IdeaRadar`; key không được trả lại frontend, không nằm trong source code và vẫn còn sau khi khởi động lại hoặc cập nhật project.

Gemini key pool retry lỗi mạng/503 tối đa 2 lần trên cùng key (backoff nhẹ), chuyển key ngay khi gặp quota/429 hoặc auth/401/403, và đặt cooldown cho key lỗi.

## Bodong Companion

Prompt Lab tạo Execution Queue đúng cấu trúc của **Redesign HD** (1 URL + 1 trường `Thay đổi`) và **Bulk Redesign HD** (nhiều URL + instruction riêng từng dòng). Tải Chrome Companion từ phần **Thiết lập Bodong Companion** trong Prompt Lab, giải nén rồi cài bằng `chrome://extensions` → **Developer mode** → **Load unpacked**. Dán mã ghép nối hiển thị trong Idea Radar vào popup extension.

Mặc định companion tự chọn nhóm Redesign/mode HD, điền URL và instruction rồi dừng ở `READY_FOR_REVIEW`. Chỉ khi người dùng bật **Auto Run** và xác nhận số dòng/credit trong Idea Radar, extension mới bấm nút tạo ảnh. Job và checkpoint được lưu trong `%LOCALAPPDATA%\IdeaRadar\bodong-bridge`.

Server mặc định chỉ bind vào `127.0.0.1`, không mở endpoint AI cho các máy khác trong mạng nội bộ.

Khi chuẩn bị một bản release sạch, chạy `npm run release:clean`. Đây là thao tác duy nhất của project xóa toàn bộ thư mục private data của Idea Radar; script yêu cầu marker hợp lệ và cờ xác nhận release để tránh xóa nhầm.

## Phiên làm việc

Query plan, refs, ảnh, Candidate Board, REF SCORE và lựa chọn card được tự động lưu theo phiên trong `%LOCALAPPDATA%\IdeaRadar\runs`. Refresh trình duyệt hoặc restart server sẽ mở lại phiên active gần nhất. Bộ chọn phiên trên thanh đầu trang cho phép mở phiên cũ, tạo phiên mới và xóa vĩnh viễn từng phiên; dữ liệu chỉ mất khi người dùng xóa phiên hoặc chạy release cleanup.

Backend foundation for turning heterogeneous POD research inputs into a single ranked candidate pool.

## Implemented vertical slice

- Input types: `keyword`, `search_result_url`, `product_url`, `image_url`, `upload`.
- Inline search-result ingestion for early integration and testing.
- Canonical source-candidate schema.
- Deduplication by product ID, image hash, URL, or file path.
- Hard rejection for IP and unusable visual inputs.
- Candidate Board dùng tín hiệu marketplace và lựa chọn thủ công để đưa thẳng vào Redesign Auto/Style.
- JSON HTTP API and CLI.
- Zero runtime dependencies.

## Run

```powershell
npm test
npm run demo
npm start
```

API:

```text
GET  /health
POST /v1/candidates/discover
```

Example request:

```powershell
Invoke-RestMethod `
  -Method Post `
  -Uri http://localhost:8787/v1/candidates/discover `
  -ContentType application/json `
  -Body (Get-Content -Raw examples/keyword-request.json)
```

## Integration contract

Keyword and search-result inputs can include `input.items` immediately. Production search adapters should implement:

```js
searchProvider.search(keyword, context) -> Array<SourceItem>
pageExtractor.extract(url, context) -> Array<SourceItem>
```

## Thư viện idea và Prompt Lab

Merch Spy và Etsy Spy là thư viện độc lập với các phiên thiết kế. Merch tự nhập candidates từ các phiên cũ vào `%LOCALAPPDATA%\IdeaRadar\merch-spy\library.json`, chống trùng theo marketplace + ASIN (hoặc link ảnh), giữ keyword nguồn, ghi chú, trạng thái và ngày cập nhật. Quét thêm bổ sung/cập nhật thư viện; xóa phiên hoặc queue không xóa idea. Lưu trữ/Bỏ qua có thể khôi phục trong bộ lọc trạng thái. File thư viện lỗi sẽ chặn ghi, không bị coi là thư viện rỗng; bản hợp lệ trước đó giữ ở `library.json.bak`.

Tick idea trong một trong hai Spy → **Đưa vào Prompt Lab** → chọn các ảnh tại **Idea đã chọn** → chọn mode và tạo 1 job/mẫu hoặc mở khối nhân bản Auto/Style. Đây là bản chụp ảnh/title tại lúc chọn, không di chuyển/xóa nguồn; chọn lại không tạo trùng đầu vào. Vùng đầu vào và queue lưu theo phiên. Queue khác mode không tự bị xóa để nhường chỗ; tạo phiên khác nếu muốn chạy một mode khác. Luồng gửi/tracking vẫn dùng Bodong trên aidesignmmo.com như trước.

## Chọn thư mục lưu PNG

Trong Output Review, bấm **Chọn / đổi thư mục** để duyệt thư mục ngay trong Idea Radar, không mở hộp thoại Windows/Chrome. Bấm tên thư mục con hoặc **Lên một cấp**; cũng có thể dán đường dẫn đầy đủ rồi bấm **Mở thư mục**. Để tạo thư mục con, bấm **Tạo thư mục mới**, nhập tên và bấm **Tạo và mở**. Tên trùng/không hợp lệ sẽ được báo lỗi, không ghi đè. Bấm **Dùng thư mục này** để lưu bền vững; **Hủy** hoặc Escape giữ nguyên lựa chọn cũ (không xóa thư mục vừa tạo). Thư mục nằm trên máy đang chạy server Idea Radar. Không cần cấp quyền Chrome hoặc reload Companion. File tải xuống giữ tên gốc và không ghi đè file đã có.

## Next modules

1. Marketplace provider using an authorized API/data source.
2. Image download, perceptual hashing, OCR, and mockup/artwork quality checks.
3. Redesign HD submission queue and result polling.
6. Google Sheets/Supabase persistence and reviewer feedback loop.
# Platform Analytics (Companion v0.11.21)

Trong Prompt Lab, chọn **Platform Analytics → Tắt · chỉ PNG** (mặc định) hoặc marketplace muốn phân tích. Cấu hình được lưu theo phiên và chụp riêng vào từng job khi gửi. Tắt sẽ chủ động chọn “Không dùng Analytics” trên Bodong, không kế thừa lựa chọn Amazon còn sót từ job trước.

Khi bật, Output Review hiển thị tiến độ metadata và nút **Excel Analytics** cho từng chuỗi. Một file `.xlsx` bao gồm tất cả output/biến thể của chuỗi đó, chỉ một sheet `Analytics` với đúng thứ tự: **Tên file PNG, Title, Brand name, Bullet 1, Bullet 2, Description, Biến thể, Mode, Platform, Analytics status, IP risk level, IP risk score**. Tên PNG khớp tên file tải xuống, không chứa URL/query. Metadata gốc vẫn lưu trong Idea Radar nhưng không xuất các cột phụ hoặc sheet dữ liệu thô. Không tự chấm điểm hay bịa dữ liệu thiếu; `PENDING`/`UNAVAILABLE` không đồng nghĩa IP risk thấp.

File được cập nhật tự động trong thư mục dữ liệu `bodong-bridge/analytics/<batch-or-job-id>.xlsx`; tải lại qua Output Review sẽ nhận bản mới nhất. Metadata có thể về sau PNG. Hãy giữ Chrome đăng nhập Bodong và Companion hoạt động để tiếp tục đồng bộ. Mất kết nối/khởi động lại không xóa metadata đã thu. Lỗi analytics không làm retry design. Xóa phiên hoặc lịch sử Output Review cũng dọn file analytics tương ứng.

Nếu lịch Bulk trả ảnh mà thiếu chỉ số seed, analytics vẫn được giữ trong cùng báo cáo với nhãn “Chưa xác định seed”. Không suy đoán liên kết từ vị trí, thời gian hoặc title; nếu sau đó có liên kết chắc chắn thì metadata chuyển sang đúng output, không tính trùng.

