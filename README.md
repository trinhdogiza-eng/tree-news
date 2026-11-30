# Tree Tin Tức

Trang đọc tin cho Tree Ebook. GitHub tự chạy `build.py` khoảng 30 phút một lần:
lấy tin từ các báo trong `sources.json`, tải nội dung bài, dịch tin nước ngoài sang
tiếng Việt, rồi đăng lên GitHub Pages.

## Thêm / bớt báo

Sửa file `sources.json` (bấm vào file trên GitHub → biểu tượng bút chì → sửa → Commit).
Mỗi báo là một dòng:

```json
{ "name": "Tên báo", "url": "link RSS của báo", "tr": true }
```

`"tr": true` nghĩa là báo nước ngoài, cần dịch sang tiếng Việt. Báo tiếng Việt thì bỏ phần này.
Sau khi lưu, GitHub tự cập nhật trang trong vài phút.

## Cấu trúc

- `sources.json` – danh sách mục và báo
- `build.py` – chương trình lấy tin, tải bài, dịch
- `site/` – giao diện trang tin (index.html, app.js)
- `.github/workflows/build.yml` – lịch chạy tự động
