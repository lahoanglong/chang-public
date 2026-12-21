# Chặng · dữ liệu trạm sạc

Lịch sử trạng thái trạm sạc ô tô VinFast, chụp mỗi giờ từ dữ liệu công khai của trang tìm trạm sạc VinFast.

- `data/index.json`: danh sách mã trạm; vị trí trong danh sách là vị trí ký tự trong mỗi bản chụp.
- `data/stations.json`: mã trạm → tên, địa chỉ, vĩ độ, kinh độ, ngày dự kiến mở, kiểu truy cập.
- `data/history/YYYY-MM-DD/HH-<gen>.json.gz`: mỗi bản chụp một chuỗi ký tự, mỗi ký tự là trạng thái một trạm (A sẵn sàng, B đang bận, I không hoạt động, U không khả dụng, O ngừng phục vụ, - không có). Giờ Việt Nam.
- `data/stations.gen.json`: bản chụp (generation) mới nhất đã ghi vào `stations.json`; bản chụp cũ tải bù không ghi đè thông tin mới hơn.
- `data/gaps.json`: các bản chụp tải lỗi và lý do; xoá khỏi danh sách khi tải lại được.
- `data/stats.json`: 30 ngày gần nhất, mỗi trạm: % thời gian hoạt động, % thời gian bận, mức bận theo từng giờ trong ngày (0–9).

Trang `https://lahoanglong.github.io/chang-public/` có trang lập kế hoạch chuyến đi và trang gửi bài hát lên xe. Không có dữ liệu cá nhân trong repo này; lịch đi chỉ nằm trong trình duyệt và được mã hoá khi gửi sang điện thoại.
