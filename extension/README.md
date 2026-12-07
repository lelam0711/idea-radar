# Idea Radar Companion v0.11.28

Etsy Spy: đọc badge từ buybox sản phẩm chính, hỗ trợ layout `alp-primary` mới; không dùng toàn trang làm nguồn views/carts. Bộ lọc JS dùng chung với server, không lọc nhầm theo URL hoặc alt ảnh phụ khi đã có title. Có ngân sách mở chi tiết cho cả listing không sale; shop chưa kiểm tra đủ không tự bị bỏ theo dõi vì rỗng. Keyword Explorer đọc Related Searches trong trang search, tối đa 20 keyword gốc, một tầng, dùng chung worker/nhịp nghỉ/checkpoint/xác minh; không tự quét keyword con. Không dùng endpoint autocomplete chưa kiểm chứng.

Related ưu tiên đọc 8 vị trí qua dữ liệu của chính carousel: giữ nguyên các card ban đầu và dùng request GET `/sspa/paginate` giống nút Next để lấy phần còn thiếu. Đã đối chiếu request thật (`offset`, `count`, `pg`, `oData`), không click link quảng cáo, không đổi trang carousel, không cần focus/khởi tạo UI. Chỉ xét đủ 8 vị trí rồi mới lọc, không lấy vị trí 9 để bù. Request có thể trả sẵn 14 card như Next của Amazon nhưng chỉ phần cần cho 8 vị trí được sử dụng. Tham số/token đọc trực tiếp và chỉ sử dụng trong tab Amazon; không lưu vào checkpoint/server. HTTP lỗi, chuyển hướng xác minh hoặc thứ tự không rõ đều không được coi là hết carousel. Khi widget không hỗ trợ endpoint này mới dùng nhánh DOM nghiêm ngặt bên dưới. Audit ghi `relatedReadMethod` và bằng chứng offset/số card, không ghi token.

Chờ class `a-carousel-initialized` trước khi đọc phân trang; dữ liệu HTML ban đầu có thể hiển thị sai `Page 1 of 1` dù cấu hình có 400 mục. Chỉ xác nhận hết carousel khi có số trang cuối rõ ràng, không còn Next và dữ liệu không loading; trạng thái này phải ổn định qua 6 lần đọc cách nhau 500 ms sau khi cuộn khởi tạo lại. Cấu hình còn nhiều mục hơn số đã đọc cũng bác bỏ kết luận hết. Thiếu nút Next nhưng không có số trang không đủ bằng chứng: job tạm dừng và giữ checkpoint. Audit lưu `relatedEndEvidence`; lần đọc lỗi lưu `relatedReadIssue` (không lưu token/cookie) để kiểm tra cơ sở kết luận.

Khi bấm Tiếp tục với lượt related cũ, giữ candidates đã thu thập và kiểm tra lại các nguồn dưới 8 vị trí chưa có bằng chứng hết carousel, cùng nguồn bị loại bởi cụm chung `rock band` (đã bỏ riêng khỏi chính sách Merch Spy). Nguồn 8 vị trí đã hoàn tất không bị quét lại vô ích. Audit cũ giữ riêng dưới `RELATED_SOURCE_HISTORY`, không trộn thành kết quả đọc mới; carousel Amazon có thể thay đổi sản phẩm theo thời điểm.

Related luôn cuộn carousel vào viewport và chờ dữ liệu ổn định trước khi đọc. Đọc đúng tối đa 8 **vị trí trước lọc**, kể cả khi cần hơn hai trang trên cửa sổ hẹp. Chỉ nhận trang kế tiếp khi số trang tăng đúng một và dãy ASIN thay đổi. Nếu còn trang mà không chuyển được, tạm dừng tại nguồn hiện tại thay vì coi 7 mục là hoàn tất; dãy thực sự hết sớm được ghi `END_OF_CAROUSEL`. Không lấy thêm vị trí thứ 9 để bù các mục bị loại/trùng.

Amazon có cửa sổ worker riêng (cùng profile Chrome), độc lập với Etsy/Bodong. Nút **Mở cửa sổ Chrome quét Amazon** chỉ đưa worker ra trước khi cần; mặc định không lấy focus. **Dừng quét** gửi lệnh dừng cho Companion, giữ ứng viên đã thu thập và checkpoint trên server; chỉ đóng tab worker do tool quản lý. Có thể tiếp tục cùng lượt sau đó.

Merch Spy dùng Chrome hiện tại cho Keyword, Search URL và Related. Cần cho phép `https://www.amazon.com/*` sau khi Reload. Không tự chuyển sang Edge; Edge chỉ chạy khi người dùng chọn dự phòng trong Idea Radar. Ưu tiên đọc tab PDP đã mở theo ASIN, không điều hướng/đóng tab của người dùng. Job Chrome lưu checkpoint trên server; có thể Tiếp tục hoặc Dừng sau refresh/mất kết nối. CAPTCHA/Continue shopping làm tạm dừng, không tự vượt qua.

Platform Analytics: tự chọn đúng bật/tắt trước khi tạo ảnh, kể cả Platform từng dòng Bulk. Đồng bộ bảng `design_analytics` theo đúng URL PNG và marketplace, độc lập với vòng đời tạo ảnh. Dữ liệu đến muộn vẫn được thu về; không gọi Vision QA hay retry tạo ảnh vì thiếu analytics. Cần Reload extension sau khi cập nhật.

## Theo dõi total sales của shop Etsy

Khi quét storefront, đọc total sales từ header và gửi về thư viện shop; thiếu dữ liệu không ghi đè sales đã biết bằng 0. Nhóm shop và danh sách quét được Idea Radar chốt ở đầu job, dùng lại khi khôi phục.

## Bản sửa chạy nền v0.11.19

- `bodong-dom-runtime.js` phải được nạp trước content script. Điều kiện form được kiểm tra ngay, sau đó theo dõi bằng MutationObserver; không đợi trang được focus hay requestAnimationFrame.
- Slider chờ từng thay đổi thực của React/Radix, bỏ vòng timer 12ms cho từng phím mũi tên. Các khoảng nghỉ UI ngắn chuyển sang message/background clock của service worker.
- Worker nhận tín hiệu đánh thức ngay khi background đã ghi nhận kết quả của request ID thuộc tab đó. Điều hướng ngắn không dùng page timer; timer cũ không được điều hướng ra khỏi một job mới đang chạy.
- Không gọi `tabs.update({active:true})` hoặc focus cửa sổ để giả lập chạy nền. Không thay đổi cấu hình tiết kiệm điện hay cài đặt bảo mật Chrome.
- Kiểm thử giả lập: timer trang không được thực thi, document ở trạng thái hidden; form và slider vẫn cập nhật được qua DOM. Cần probe trên Chrome thật sau khi áp dụng, không chuyển vào các tab worker trong lượt probe.
- Chỉ áp dụng khi batch đang chạy đã hoàn tất; restart server và Reload Companion cùng phiên bản. Không tự nâng cấp giữa chuỗi.

## Song song tối đa 5 mẫu

Chọn **Chạy ngay · song song tối đa 5 mẫu** trong Prompt Lab. Một batch nhận tối đa 100 dòng (mỗi dòng có thể là một similarity/style riêng). Companion mở tối đa 5 tab worker không lấy focus trong một cửa sổ Chrome riêng, cùng profile đã đăng nhập. Mỗi tab chỉ xử lý một ảnh tại một thời điểm bằng form Bodong thông thường; job nào xong thì slot đó nhận job tiếp theo. Không nhân 5 thêm lần nữa bên trong mỗi tab. Chế độ tuần tự và đặt lịch vẫn giữ nguyên.

Queue, worker lease, request ID, output và ngân sách retry lưu bền vững tại server. Sau reload/restart, job đã SUBMITTED chỉ được nối lại tracking, không gửi lại ngay. Job lỗi retry riêng; hết lượt bỏ qua, không hủy 4 job còn lại. Worker đã hoàn tất có thể nhận mẫu kế tiếp ngay, không có khoảng nghỉ tuần tự 15–120 giây. Luôn giữ Chrome mở và máy không sleep.

API/job ID là nguồn chính. Với batch song song, đối soát Supabase chỉ dùng request ID chính xác; DOM trên tab kết quả riêng vẫn được dùng khi có output rõ ràng. Không đoán output từ trang Tài Nguyên theo giờ/tên vì các mẫu có thể dùng chung ảnh đầu vào. Trường hợp chưa gán chắc chắn vẫn có thể cần kiểm tra thủ công, thay vì nhận nhầm output.

Đã kiểm tra helper pool trong frontend công khai Bodong bằng processor giả lập 6 tác vụ: tối đa 5 đang chạy, ảnh thứ 6 bắt đầu khi ảnh thứ 3 xong, trước khi ảnh thứ 1 xong. Đây không phải kết quả generate thật; không dùng credit. Probe generate thật cần xác nhận số ảnh/mode và reload đúng bản Companion.

## Etsy verification và khôi phục lượt quét

v0.11.17 bỏ qua iframe xác minh ẩn/siêu nhỏ và chữ CAPTCHA trong URL sản phẩm/query. Chỉ coi là xác minh khi có khung/tiêu đề/thông báo phù hợp đang hiển thị; đọc lại cùng trang hai lần (không reload) trước khi dừng. Lý do, URL, thời điểm và số mẫu xác nhận được lưu cùng kết quả lỗi. CAPTCHA thật vẫn dừng để người dùng xử lý, không tự vượt qua.

Nhật ký `etsy-spy/scan-jobs.json` giữ job ID, đầu vào và checkpoint qua restart. Companion kiểm tra mỗi 30 giây để nối lại cả lượt quét thủ công đang RUNNING sau mất kết nối/reload. Các trang tìm kiếm, listing đại diện đã hoàn tất và shop đã quét xong được bỏ qua; nếu bị ngắt giữa shop thì shop đó được đọc lại, không đếm trùng ứng viên. Với rà soát thư viện, listing đã hoàn tất được bỏ qua. Chỉ bắt đầu lưu checkpoint từ phiên bản này; lượt bị ngắt ở bản cũ không có đủ checkpoint để khôi phục chính xác.

Lượt BLOCKED/FAILED không tự vượt qua xác minh. Kiểm tra tab Etsy rồi bấm **Tiếp tục lượt bị ngắt**. Lượt bị chủ động hủy hoặc đã hoàn tất không tự chạy lại. Lịch quét đã bị tạm dừng cần tiếp tục riêng. Nhịp quét mặc định vẫn là 5 giây/trang, nghỉ 3 phút sau 15 trang.

Khi đang chạy Bodong, không reload extension/restart server để áp dụng bản này. Chờ chuỗi kết thúc rồi restart Idea Radar và reload Companion cùng phiên bản. Queue/output Bodong vẫn được giữ trong dữ liệu riêng; phiên bản này không thay đổi cơ chế chạy tuần tự Bodong.

1. Giải nén file extension.
2. Mở `chrome://extensions` trong Chrome profile đang đăng nhập Bodong Social.
3. Bật **Developer mode**.
4. Chọn **Load unpacked** và trỏ tới thư mục đã giải nén.
5. Trong Idea Radar → Prompt Lab → Thiết lập Idea Radar Companion, sao chép mã ghép nối.

Companion v0.11.16 chạy Etsy Spy và Bodong trong các cửa sổ worker riêng của cùng profile Chrome. Tùy chọn **Chạy nền trong cửa sổ riêng** mặc định bật và lưu tại server Idea Radar. Worker mở phía sau, điều hướng bằng DOM/API và không lấy focus khi chuyển trang; tab cá nhân không bị dùng làm worker. Bấm **Mở cửa sổ Etsy/Bodong** khi muốn xem hoặc xử lý xác minh. Nên để cửa sổ worker nằm phía sau; máy phải còn thức và Chrome phải còn chạy. Extension gửi nhịp đánh thức tracker Bodong mỗi 30 giây để hỗ trợ khi timer của tab nền bị Chrome làm chậm.

Etsy có **Nhịp quét & khoảng nghỉ** lưu bền tại server: mặc định cách ít nhất 5 giây giữa các trang và nghỉ 3 phút sau mỗi 15 trang (kể cả trang đầu của cửa sổ worker). Bộ đếm và mốc kết thúc nghỉ lưu trong profile, dùng chung qua keyword/job và reload extension. Khoảng nghỉ hiển thị tiến độ, có thể hủy job trong lúc chờ, và không gửi yêu cầu đến Etsy. Verification trong nội dung, tiêu đề hoặc iframe sẽ làm dừng quét. Trang EMPTY_PAGE kéo dài được đưa vào trạng thái tạm dừng cần kiểm tra, thay vì FAILED; mọi lịch đang bật cũng tạm dừng để chờ người dùng. Giảm nhịp truy cập không bảo đảm Etsy sẽ không yêu cầu xác minh.

Tool không cố vượt CAPTCHA/DataDome: nếu Etsy hiện “Verification Required”, báo unusual activity hoặc yêu cầu xác minh, lượt quét và lịch liên quan sẽ tạm dừng an toàn để người dùng xử lý. Etsy Spy hỗ trợ quét shop theo Most Recent hoặc Relevance/thứ tự mặc định của shop, quét trực tiếp kết quả keyword và tự nhận các lượt quét đến hạn từ bộ lập lịch lưu bền của Idea Radar. Luồng trực tiếp lọc card trước khi tính quota, giữ tín hiệu card khi trang chi tiết không lặp lại badge, rồi xác nhận views, carts và lượt bought trong 24 giờ trước khi gửi qua cùng bộ lọc thư viện. Các listing thêu/embroidered được loại ngay từ card storefront trước khi mở chi tiết. Nếu Chrome giữ trạng thái tải quá lâu nhưng trang đã có nội dung, Companion đọc trực tiếp nội dung và tiếp tục thay vì làm hỏng toàn bộ job. Tab Etsy của worker tự đóng khi hoàn tất thành công; khi gặp Verification hoặc lỗi, tab được giữ lại để người dùng xử lý.
6. Bấm icon extension, dán mã và chọn **Lưu và kiểm tra**.
7. Tạo Execution Queue rồi bấm **Gửi sang Bodong**.

Mặc định extension chỉ điền form và dừng để kiểm tra. Chỉ khi bật **Auto Run** trong Idea Radar, extension mới bấm nút tạo ảnh sau khi điền xong.

Khi chạy Auto Run, extension bắt `request_id` từ response tạo job của Bodong, rồi theo dõi trạng thái và URL output trực tiếp trong `image_generations`. Kết quả được gửi về Output Review của đúng phiên Idea Radar mà không cần mở trang Tài Nguyên.

Mọi chế độ trong nhóm Redesign đều dùng tracker ba tầng, gồm Redesign/Bulk, HD, Full HD, Custom, Custom Bootleg, Auto, Style và SLL. Job ID/API là nguồn chính; Supabase đối soát theo user, ảnh nguồn và thời điểm gửi khi lỡ mất job ID; DOM/Tài Nguyên chỉ là phương án cuối khi hai tầng trước không trả URL hoặc không đủ dữ liệu để ghép seed.

Khi bật **Tự nối lại batch khi gián đoạn**, Companion kiểm tra API, Supabase và Tài Nguyên trước rồi tự chạy lại đúng job chưa có output theo giới hạn đã lưu trong Idea Radar. Job hết lượt retry sẽ bị bỏ qua để chuỗi tiếp tục; các mẫu đã có output không bị gửi lại.

Output Review chỉ là nơi tổng hợp kết quả của chuỗi job. Companion không yêu cầu Vision QA, không chấm điểm chất lượng và không tự retry một output đã tạo thành công chỉ vì chất lượng hình ảnh.

Khi đang ở trang **Tài Nguyên**, Companion vẫn kiểm kê output mới theo chu kỳ để cứu output xuất hiện trễ hoặc trường hợp API không đủ dữ liệu.

Nếu Bodong hiện thông báo bảo trì hoặc nâng cấp hệ thống, Companion chuyển job hiện tại sang **Tạm dừng bảo trì**, không tính retry và không bỏ qua seed. Companion tiếp tục thăm dò trang; khi thông báo biến mất, đúng seed đang dở được đưa lại vào queue và chuỗi tự chạy tiếp.
