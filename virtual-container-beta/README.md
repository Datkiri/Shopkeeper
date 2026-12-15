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
3. Trong game **bấm vào NPC shopkeeper** → toàn bộ Chest UI (folder, folder set,
   bảng giao dịch, mailbox, quản lý shop, chọn vật phẩm…) mở bằng
   **VirtualContainer ảo** thay cho ActionForm (xem mục *ChestFormData trên
   VirtualContainer* bên dưới).
4. Lệnh beta (giữ nguyên để test riêng lưới giao dịch):
   ```
   /scriptevent shopkeeperbeta:vc <tên_shop> [đường_dẫn_folder]
   ```
   Ví dụ: `/scriptevent shopkeeperbeta:vc myshop` hoặc
   `/scriptevent shopkeeperbeta:vc myshop weapons/swords`.
   Bấm vào một vật phẩm trong rương ảo → mở đúng giao dịch cũ (`enhancedTradeUi`).
5. Admin gõ `/scriptevent shopkeeperbeta:vcstats` để xem trạng thái cả 2 module.

## ChestFormData trên VirtualContainer (`virtualChestForm.js`)

`virtualChestForm.js` là lớp `ChestFormData` thay thế trực tiếp (cùng API
`new ChestFormData(size)`, `.title()`, `.button()`, `.pattern()`,
`.overrideInventorySlot()`, `.show(player)`) nhưng render bằng VirtualContainer
54 slot thật:

- `build-beta.mjs` chép `virtualChestForm.js` + `virtualChestFormLang.js` (sinh
  từ `texts/{vi_VN,en_US}.lang` của RP hiện tại) vào `scripts/`, chuyển 4 chỗ
  import `ChestFormData` (`main.js`, `extensions/folderSetUi.js`,
  `extensions/mailboxUi.js`, `extensions/policyAdminUi.js`) sang module mới, và
  khoá `uiMode.js` ở Chest UI (`isActionFormMode()` luôn `false`; `/e:ui` báo
  khoá thay vì đổi sang ActionForm).
- `{ translate, with }` / `{ rawtext }` được làm phẳng bằng bảng lang bundle
  (ItemStack chỉ nhận chuỗi thuần cho `nameTag`/lore). Dòng đầu của tên thành
  `nameTag`, các dòng sau + mô tả thành lore.
- Texture `textures/ui/...` được ánh xạ sang item vanilla (mũi tên, rào chắn,
  ngọc lục bảo, kính nhuộm…); texture lạ → `minecraft:info_update2`; `texture`
  rỗng/undefined → ô trống (chịu được `folderSetUi.js:129`).
- **Click = chọn ô**: `virtualContainerItemChange` là after-event nên không huỷ
  được. Mỗi thay đổi được gom theo tick: khôi phục ô về hiển thị gốc → đóng
  container → hoàn trả item player đặt vào (trước) → thu hồi item vừa lấy được
  (baseline inventory, khớp descriptor chính xác rồi fallback typeId, quét item
  rơi trong bán kính 6 block) → resolve `{ canceled:false, selection:slot,
  inventorySlot:null }` sau 4 tick.
- Trả item đặt vào **trước** bước thu hồi để trò "di chuyển icon giữa 2 ô" không
  tạo ra bản sao miễn phí của vật phẩm hiển thị (cùng sửa ở `virtualTradeUi.js`).
- `inventorySlot` luôn `null`: inventory thật đã hiển thị sẵn dưới container;
  `mailboxUi.js` / `policyAdminUi.js` coi `null` là click thường nên vẫn đúng.
- `ChestFormData("81")` (shulker/bundle preview trong `enhancedTradeUi_Chest`)
  bị giới hạn còn 54 ô; phần lưới bấm được giữ nguyên.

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

### Đã sửa: lỗi "Quyền / Read Only" từ các hàm VirtualContainer

`@minecraft/server 2.13.0-beta` gắn `@privilege no-restricted-execution` cho
`create` / `open` / `close` / `setItem` — các hàm này **ném lỗi quyền** nếu gọi
trong *restricted-execution mode*, và callback của `virtualContainerItemChange` /
`virtualContainerClose` chính là môi trường đó. Bản beta đầu tiên gọi `setItem`
trực tiếp trong callback rồi nuốt lỗi bằng `catch (_) {}`: vừa gây lỗi quyền, vừa
**lặng lẽ làm hỏng bước khôi phục ô** (nguy hiểm vì ô bị lấy nhưng vẫn hiện đồ).

Cách sửa:
- Mọi lời gọi thay đổi (`create` / `open` / `close` / `setItem`) đều đi qua
  `deferVc()` → `system.run()` (chạy ở chế độ thường, được phép ghi).
- Lỗi được **phân loại và log rõ ràng** (`restricted: true/false`), không còn nuốt.
- Nếu khôi phục ô thất bại → **đóng bảng + báo player** thay vì để ô bị lấy treo.
- `session.busy` chặn click trong lúc restore/render còn chờ → tránh lấy đôi.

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
không bị sửa.

`node tests/run-all.mjs` chạy **static privilege scan** trước: quét mọi lời gọi
thay đổi của VirtualContainer ở **cả** `virtualTradeUi.js` và `virtualChestForm.js`,
đảm bảo nằm trong `deferVc()` và không bị `catch` rỗng nuốt
(`tests/vc-privilege-scan.mjs`). Sau đó chạy:
`virtual-container-ui.beta.test.mjs` (79 assertion: mock restricted-execution,
folder/Back, title 256 byte, anti-dupe baseline, `playerLeave`) +
`virtual-chest-form.beta.test.mjs` (97 assertion: render translate/texture map,
click take/place/swap/merge/partial/batch, chống dupe khi di chuyển icon, lỗi
restore/thiếu manager, đóng/replace/playerLeave) + 2 bộ stable. Tất cả pass.

Chạy riêng bộ beta:

```
node --experimental-loader ./tests/loader-beta.mjs tests/virtual-container-ui.beta.test.mjs
```
