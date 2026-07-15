# Gia Phả Việt

Nền tảng tạo gia phả trực tuyến nhiều người dùng. Mỗi gia phả có dữ liệu, ảnh, thành viên và phân quyền riêng. Dự án sử dụng hạ tầng Cloudflare độc lập và khởi tạo từ cơ sở dữ liệu trống.

## Chức năng

- Đăng ký và đăng nhập bằng số điện thoại, mật khẩu.
- Mỗi chủ tài khoản tự tạo gia phả riêng.
- Gói miễn phí tối đa 15 người, được kiểm tra tại API chứ không chỉ khóa ở giao diện.
- Chủ gia phả tạo link mời theo vai trò: người xem, thành viên, trưởng họ hoặc Admin.
- Thành viên chỉ đề nghị sửa nhánh của mình; Admin duyệt trước khi công khai.
- Sơ đồ nhiều đời, nhiều vợ/chồng, tìm kiếm, danh sách, bảng vàng, xưng hô và xuất Excel.
- Ảnh tự nén ở trình duyệt rồi lưu trên Cloudflare R2.
- Dữ liệu chữ, tài khoản, phân quyền và nhật ký duyệt lưu trên Cloudflare D1.
- Trang `/platform` dành riêng cho chủ hệ thống để mở gói, tăng số người, tăng dung lượng hoặc tạm khóa gia phả.

## Cách ly dữ liệu

Mọi bảng thuộc gia phả đều có `family_id`. Mọi API xem hoặc sửa dữ liệu đều kiểm tra đồng thời:

1. phiên đăng nhập hợp lệ;
2. tài khoản còn hoạt động;
3. tài khoản có membership trong đúng gia phả;
4. vai trò có đủ quyền cho thao tác;
5. gia phả chưa bị tạm khóa.

Ảnh R2 có đường dẫn riêng theo `family_id`; API ảnh kiểm tra membership trước khi trả tệp.

## Cấu trúc

| Đường dẫn | Nội dung |
|---|---|
| `public/app.js` | Giao diện gia phả, đăng ký, dashboard, Admin và trang cấp gói |
| `public/styles.css` | Giao diện máy tính và điện thoại |
| `functions/_lib/core.js` | Phiên đăng nhập, mật khẩu, số điện thoại và quyền tenant |
| `functions/_lib/family.js` | Chuẩn hóa người, quan hệ và phạm vi sửa của thành viên |
| `functions/api/[[path]].js` | API D1, R2, link mời, quota và quản trị nền tảng |
| `cloudflare-schema.sql` | Cấu trúc D1 sạch, không có dữ liệu người dùng |
| `tests/` | Kiểm thử học vị, xưng hô, phân quyền và cách ly tenant |

## Dựng Cloudflare mới

Không dùng D1, R2 hoặc Pages project của gia phả đang hoạt động.

```powershell
npm install
Copy-Item wrangler.toml.example wrangler.toml
npx wrangler login
npx wrangler d1 create <TEN_D1_DATABASE>
npx wrangler r2 bucket create <TEN_R2_BUCKET>
npx wrangler pages project create <TEN_PAGES_PROJECT> --production-branch main
```

Điền tên project, tên bucket và D1 Database ID vào `wrangler.toml` cục bộ. Tệp này đã bị Git bỏ qua.

Tạo bảng:

```powershell
npx wrangler d1 execute <TEN_D1_DATABASE> --remote --file cloudflare-schema.sql
```

Trong Cloudflare Pages, tạo các secret:

- `AUTH_SECRET`: chuỗi ngẫu nhiên dài để ký cookie.
- `PLATFORM_ADMIN_PHONE`: số điện thoại của chủ hệ thống.
- `PLATFORM_ADMIN_PASSWORD`: mật khẩu riêng của trang `/platform`.
- `TURNSTILE_SECRET_KEY`: secret Turnstile; để trống khi chạy local.

Tạo biến thường:

- `SUPPORT_CONTACT`: câu liên hệ khi cần mở gói.
- `TURNSTILE_SITE_KEY`: site key Turnstile.

Không ghi giá trị thật vào GitHub hoặc README.

## Triển khai

```powershell
npm test
python export_static.py
npx wrangler pages deploy deploy-public
```

## Luồng cấp gói

1. Gia phả mới nhận gói `free`, tối đa 15 người và 50 MB ảnh.
2. Khi đủ 15 người, API từ chối thêm mới và trả thông tin liên hệ.
3. Chủ hệ thống mở `/platform`.
4. Chuyển gói sang `extended`, nhập giới hạn người và dung lượng ảnh cần cấp.
5. Thay đổi được ghi vào `platform_audit_log`.

Đây là cấp quyền thủ công, chưa có thanh toán trực tuyến.

## Ước tính 10 GB R2

Ước tính phụ thuộc số ảnh và dung lượng sau nén:

| Cách dùng | Dung lượng trung bình | Số người xấp xỉ |
|---|---:|---:|
| Chỉ một ảnh đại diện | 0,5 MB/người | khoảng 20.000 người |
| Ảnh đại diện và 2 ảnh khác | 1,2-2 MB/người | khoảng 5.000-8.500 người |
| Mỗi gia phả miễn phí dùng đủ 50 MB | 50 MB/gia phả | khoảng 200 gia phả, tương đương 3.000 người ở mức 15 người/gia phả |

Hệ thống giới hạn mỗi ảnh 900 KB và giao diện tự nén ảnh trước khi tải. Đây là ước tính dung lượng, không phải cam kết số người truy cập đồng thời.

Tài liệu Cloudflare hiện hành:

- D1 Free: tối đa 500 MB cho mỗi database và 5 GB tổng trên tài khoản: <https://developers.cloudflare.com/d1/platform/limits/>
- R2 Standard có 10 GB-tháng miễn phí: <https://developers.cloudflare.com/r2/pricing/>
- Pages Functions dùng hạn mức Workers Free: <https://developers.cloudflare.com/pages/functions/pricing/>

## Bảo mật còn cần biết

- Đăng ký bằng số điện thoại hiện dùng số điện thoại làm tên đăng nhập, chưa xác minh quyền sở hữu bằng SMS OTP.
- Turnstile nên được bật trước khi cho đăng ký công khai.
- SMS OTP thường cần dịch vụ trả phí; chỉ bổ sung sau khi có nhà cung cấp và ngân sách.
- Không cho Admin của một gia phả đổi mật khẩu tài khoản toàn hệ thống, vì một tài khoản có thể tham gia nhiều gia phả.
- Cần sao lưu D1 định kỳ và đặt lifecycle/giám sát dung lượng R2.

## Kiểm thử

```powershell
npm test
```

Bộ kiểm thử kiểm tra cả điều kiện `family_id`, quota 15 người, R2 riêng và quyền sửa theo nhánh.

