# Gia Phả Việt

Nền tảng tạo nhiều gia phả độc lập trên Cloudflare. Mỗi chủ gia phả tự đăng ký bằng số điện thoại, quản lý dữ liệu của mình và mời thành viên bằng liên kết phân quyền.

Kho mã nguồn chỉ chứa chương trình và tài liệu vận hành. Tài khoản, mật khẩu, dữ liệu gia phả và ảnh thật không được lưu trong Git.

## Chức năng chính

- Mỗi tài khoản đăng ký thông thường là chủ của 1 gia phả độc lập. Toàn nền tảng có thể phục vụ nhiều gia phả của nhiều chủ khác nhau.
- Gói miễn phí có tối đa 10 người và 20 MB ảnh cho mỗi gia phả.
- Người thứ 11 chỉ được thêm sau khi quản trị nền tảng mở gói thủ công.
- Chủ gia phả có thể gửi yêu cầu ghi rõ muốn mở lên bao nhiêu người; quản trị nền tảng duyệt hoặc từ chối trên `/platform`.
- Vai trò trong từng gia phả gồm chủ gia phả, Admin gia phả, trưởng họ, thành viên và người xem. Quản trị hệ thống là tài khoản riêng của chủ nền tảng.
- Tài khoản quản trị nền tảng được đánh dấu riêng trong cơ sở dữ liệu, đăng nhập tại `/platform` và có thể tự đổi mật khẩu; Admin gia phả không thể truy cập khu này.
- Thành viên chỉ đề nghị sửa bản thân, vợ/chồng và nhánh con cháu; quản trị duyệt trước khi công khai.
- Có sơ đồ gia phả, danh sách, bảng vàng, tra cứu xưng hô, nhập/xuất dữ liệu và quản lý lời mời.
- Toàn bộ website chạy trên Cloudflare Pages, không phụ thuộc máy cá nhân.

## Kiến trúc dữ liệu

| Thành phần | Nơi lưu | Nội dung |
| --- | --- | --- |
| Mã nguồn | GitHub | HTML, CSS, JavaScript, Functions và tài liệu |
| Website | Cloudflare Pages | Giao diện và API chạy trực tuyến |
| Dữ liệu chính | 1 Cloudflare D1 | Tài khoản, quyền, cây gia phả, lời mời và nhật ký |
| Ảnh | 8 Cloudflare D1 riêng | Dữ liệu ảnh dạng BLOB, được API phân vào kho còn trống nhất |

Mỗi kho ảnh có ngưỡng mềm 475 MB. Tổng ngưỡng ảnh là 3.800 MiB để toàn bộ tài khoản Cloudflare vẫn nằm dưới giới hạn D1 Free 5 GB. Khi hết hạn mức, thao tác ghi bị từ chối, không tự chuyển sang dịch vụ trả phí.

Mọi bảng dùng `family_id` để tách dữ liệu giữa các gia phả. API luôn kiểm tra phiên đăng nhập, tư cách thành viên và quyền trước khi đọc hoặc sửa.

## Cấu trúc quan trọng

| Đường dẫn | Công dụng |
| --- | --- |
| `public/` | Giao diện người dùng |
| `functions/api/[[path]].js` | API đa gia phả, xác thực, phân quyền và quota |
| `functions/_lib/` | Chuẩn hóa dữ liệu, mật khẩu và nghiệp vụ gia phả |
| `cloudflare-schema.sql` | Cấu trúc D1 chính khi cài mới |
| `cloudflare-photo-schema.sql` | Cấu trúc cho từng D1 ảnh |
| `cloudflare-migration-*.sql` | Nâng cấp cơ sở dữ liệu đang chạy |
| `wrangler.toml.example` | Mẫu cấu hình Cloudflare không chứa bí mật |
| `tests/` | Kiểm thử quyền, quota, xưng hô và tách dữ liệu |

## Cài đặt một hệ thống mới

Yêu cầu Node.js, pnpm và một tài khoản Cloudflare Free.

```powershell
pnpm install
npx wrangler login
npx wrangler d1 create <TEN_D1_CHINH>
```

Tạo thêm 8 D1 dành cho ảnh, từ `<TEN_D1_ANH_1>` đến `<TEN_D1_ANH_8>`. Sao chép `wrangler.toml.example` thành `wrangler.toml`, rồi điền đúng tên và ID của 9 D1. Không commit `wrangler.toml` thật.

Khởi tạo D1 chính:

```powershell
npx wrangler d1 execute <TEN_D1_CHINH> --remote --file cloudflare-schema.sql
```

Chạy `cloudflare-photo-schema.sql` lần lượt cho cả 8 D1 ảnh:

```powershell
npx wrangler d1 execute <TEN_D1_ANH_1> --remote --file cloudflare-photo-schema.sql
```

Tạo Pages project, sau đó đặt các secret bằng lệnh sau. Không ghi giá trị thật vào README, ảnh chụp hoặc Git:

```powershell
npx wrangler pages secret put AUTH_SECRET --project-name <TEN_PAGES_PROJECT>
npx wrangler pages secret put PLATFORM_ADMIN_PHONE --project-name <TEN_PAGES_PROJECT>
npx wrangler pages secret put PLATFORM_ADMIN_PASSWORD --project-name <TEN_PAGES_PROJECT>
```

`AUTH_SECRET` nên là chuỗi ngẫu nhiên dài ít nhất 64 ký tự. Mật khẩu quản trị nền tảng nên khác mọi mật khẩu cá nhân.

## Kiểm thử và triển khai

```powershell
pnpm test
pnpm build
pnpm deploy
```

Sau khi triển khai, kiểm tra tối thiểu các trường hợp: đăng ký, đăng nhập, tạo đủ 10 người, chặn người thứ 11, tải/xem ảnh, mở link mời, quyền người xem và quyền thành viên.

## Mở rộng một gia phả

Trang `/platform` là cổng quản trị độc lập, chỉ dành cho quản trị nền tảng. Trang `/admin` thuộc về chủ hoặc người được cấp quyền trong từng gia phả. Tại `/platform` có thể:

- tìm gia phả theo tên, chủ sở hữu hoặc số điện thoại;
- xem danh sách tài khoản, số điện thoại, trạng thái và vai trò của từng người trong mỗi gia phả;
- xem gia phả nào đang xin mở rộng và số người được đề nghị, sau đó duyệt hoặc từ chối;
- chuyển gói từ `free` sang `extended`;
- tăng giới hạn số người và dung lượng ảnh;
- khóa hoặc mở lại một gia phả;
- xóa vĩnh viễn một gia phả cùng dữ liệu, quyền truy cập và ảnh sau bước xác nhận tên.

Người dùng thông thường không nhìn thấy trang này và không phải quản trị nền tảng. Họ chỉ là chủ hoặc thành viên trong gia phả đã được cấp quyền. Không chỉnh trực tiếp D1 khi có thể thực hiện bằng trang quản trị, vì trang này đồng thời ghi nhật ký thay đổi.

## Bảo trì lâu dài

1. Giữ quyền truy cập GitHub và Cloudflare trong tài liệu bàn giao riêng của gia đình.
2. Không đưa token, mật khẩu, file `.dev.vars` hoặc `wrangler.toml` thật lên Git.
3. Trước khi nâng cấp schema, xuất bản sao D1 và thử migration trên bản sao.
4. Chạy toàn bộ kiểm thử trước mỗi lần triển khai.
5. Theo dõi số người, dung lượng ảnh và các gia phả gần đầy trong `/platform`.
6. Khi đổi người quản trị, thay toàn bộ secret và thu hồi phiên đăng nhập cũ.

Các giới hạn, quy tắc phân quyền và cấu trúc dữ liệu nằm trong mã nguồn nên thế hệ sau có thể tiếp tục sửa, mở rộng hoặc chuyển sang hạ tầng khác mà không phụ thuộc người viết ban đầu.
