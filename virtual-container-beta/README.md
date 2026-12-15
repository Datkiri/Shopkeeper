# Shopkeeper — BETA: VirtualContainer UI (Bedrock 1.26.70 preview)

Bản **thử nghiệm**, dùng Script API **beta** `@minecraft/server 2.13.0-beta` +
`@minecraft/server-ui 2.5.0-beta` (Bedrock **1.26.70**, bật **Beta APIs**
trong world). **Không** thay thế bản stable `v1.3.2`.

> **Manifest phải ghi `2.13.0-beta` / `2.5.0-beta`.** Chuỗi tên gói npm
> `2.13.0-beta.1.26.70-preview.24` bị BDS từ chối ở **cả** 1.26.70.3 (release)
> lẫn 1.26.70.24 (preview); danh sách module thực tế chỉ có `0.1.0`, `1.19.0`,
> `2.12.0`, `2.13.0-beta`, `3.0.0-alpha`. Bản build trước đó vì thế không thể
> load được trong game. `build-beta.mjs` đã sửa.

## File

`Shopkeeper-Beta-VirtualContainer-1.26.70.mcaddon` — BP `1.4.0` + RP `1.6.0`,
`min_engine_version = 1.26.70`.

## Cách dùng

1. Tạo/copy một world Bedrock 1.26.70 preview, bật experiment **Beta APIs**.
2. Import `.mcaddon` (gồm BP + RP).
3. Trong game:
   ```
   /scriptevent shopkeeperbeta:vc <tên_shop> [đường_dẫn_folder]
   ```
   Ví dụ: `/scriptevent shopkeeperbeta:vc myshop` hoặc
   `/scriptevent shopkeeperbeta:vc myshop weapons/swords`.
4. Bấm vào một vật phẩm trong rương ảo → mở đúng giao dịch cũ (`enhancedTradeUi`).
   Hàng cuối: `« Trang trước` (ô 45) / `Trang sau »` (ô 53) khi có nhiều trang.
5. Admin gõ `/scriptevent shopkeeperbeta:vcstats` để xem trạng thái module.

## Nguyên tắc thiết kế (theo audit v1.3.1)

> **VirtualContainer là UI, KHÔNG PHẢI backend lưu trữ.**

- Container ảo **chỉ tồn tại trong RAM**, mất khi reload script/tắt world **và không
  sinh close event**. Vì vậy không có bất kỳ trạng thái kinh tế nào được ghi vào đây.
- Storage Entity (inventory 255 slot + Dynamic Properties) vẫn là nguồn lưu vật phẩm
  duy nhất. Beta **không sửa** `storage.js`, `mailbox.js` hay `tradeStore.js`.
- Icon là **ItemStack thật** đọc từ cache lưu trữ → không còn ánh xạ `typeId → texture ID`,
  do đó **không còn lỗi lệch icon** do add-on khác chèn item (vấn đề đang dùng
  ngưỡng 850 + offset ở bản stable).
- Hành động "bấm" của player được xử lý bằng cách **khôi phục slot ngay lập tức** rồi gọi
  `enhancedTradeUi`. Mọi logic withdraw/deposit vẫn đi qua code đã test ở bản stable.

## Giới hạn đã biết

- Chỉ liệt kê item nodes ở **một cấp folder** (giống hành vi Chest UI cũ; category
  dùng folder tiếp theo, không tự flatten).
- Tối đa 45 item/trang, 54 slot/container (giới hạn cứng của API).
- Cần bật Beta APIs; signature API có thể đổi ở preview sau.
- `UserBusy` (màn hình không hiện do player đang bận) chỉ log, không tự retry.
- Chưa test runtime trên BDS thật — cần kiểm tra các close reason (`PlayerDied`,
  `PlayerLeft`, `ServerClosed`) và script reload trước khi dùng cho item có giá trị.

## Build lại từ source

```bash
node virtual-container-beta/build-beta.mjs
node tests/run-all.mjs
```

Script build **copy** BP/RP từ source stable sang thư mục tạm, chèn module, patch
`main.js` (import + init + scriptevent) có assert, rồi bump manifest — source stable
không bị sửa. 31 assertion beta + 24 assertion stable đều pass.
