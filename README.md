# Shopkeeper MCPE

Một addon cửa hàng (shop/trade system) hoàn chỉnh cho **Minecraft Bedrock Edition**, cho phép tạo NPC bán vật phẩm, quản lý kho hàng, công thức chế tạo, đơn hàng mỗi ngày, hòm thư (mailbox), chính sách/giảm giá và nhiều tính năng quản trị — với giao diện đa ngôn ngữ.

| | |
|---|---|
| **Phiên bản Behavior Pack** | `1.3.1` |
| **Phiên bản Resource Pack** | `1.5.1` |
| **Engine tối thiểu** | Minecraft Bedrock `1.26.32` |
| **Script API** | `@minecraft/server` `2.9.0` (bản chính thức / stable), `@minecraft/server-ui` `2.1.0` |
| **Ngôn ngữ giao diện** | 36 ngôn ngữ (`en_US`, `vi_VN`, `zh_CN`, `ja_JP`, `ko_KR`, `ru_RU`, …) |
| **License** | [MIT](./LICENSE) — cho phép mọi quyền, kể cả thương mại hoá |
| **Tác giả / ký tên** | `ILwHee` |
| **Kho mã nguồn** | https://github.com/Datkiri/Shopkeeper |

---

## Tính năng chính

- **Hệ thống cửa hàng & NPC** — tạo shop theo tag, tuỳ biến tên NPC, dùng Tool item để import công thức từ rương/barrel/shulker box và gán vào NPC.
- **Giao diện giao dịch nâng cao** — bán item, nguyên liệu, số lượng, giới hạn tồn kho (`stock`), mức (`level`), mùa (`season`), sự kiện (`event`) và tỉ lệ thành công.
- **Chế tạo hàng loạt (craft multiple)** — nhận thưởng qua mailbox, chia theo `maxAmount` của Bedrock để tránh mất item khi stack.
- **Folder / Folder Set** — tổ chức nhiều trade thành nhóm, hỗ trợ folder lồng nhau, deco layout và quản lý storage reference an toàn.
- **Chính sách & cấu hình dùng lại (policy)** — thư viện policy cho shop, offer, event/calendar; gán hàng loạt, clone, chỉnh sửa, restock.
- **Đơn hàng mỗi ngày (daily order)** — yêu cầu item, tiến độ, phần thưởng, "Today's Special" giảm thêm 10%.
- **Mailbox** — nhận thưởng/host recipient, giao diện admin riêng.
- **Shulker box** — đọc/ghi nội dung shulker vào storage, cache có hạn.
- **Balo (`shopkeeper:balo`)** — túi đựng đồ tuỳ biến với giao diện riêng.
- **Kho bền vững (storage)** — directory lưu metadata theo `nameKey#box` (dimension, entity id, vị trí, primary, conflict), phân biệt `FOUND / EMPTY / UNAVAILABLE / CONFLICT`, chống tạo entity trùng khi chunk unload, merge duplicate an toàn theo đúng slot, migration cho world cũ. Xem thêm [Storage diagnostics](#storage--khôi-phục) trong Shop Manager.
- **Quản trị (Shop Manager)** — thêm/xoá shop, cleanup storage, diagnostics & recovery, spawn egg NPC.
- **Đa ngôn ngữ** — 36 file `.lang`, dễ thêm bản dịch mới.

---

## Yêu cầu

- Minecraft Bedrock Edition **1.26.32** hoặc mới hơn (engine tối thiểu ghi trong cả hai manifest).
- Bật **Experimental Features / Beta APIs** nếu cần thiết theo phiên bản client (addon dùng Script API 2.9.0 chính thức).
- `@minecraft/server@2.9.0` và `@minecraft/server-ui@2.1.0` — đã được khai báo trong `Shopkeeper Behavior Pack/manifest.json`.

---

## Cài đặt

1. Tải file `Shopkeeper Behavior Pack.mcaddon` từ mục **Releases** của repository (hoặc tự build — xem bên dưới).
2. Mở file `.mcaddon` bằng Minecraft Bedrock để import cả Behavior Pack và Resource Pack.
3. Tạo world mới (hoặc mở world cũ), vào **Settings → World → Behaviors Packs** và kích hoạt **Shopkeeper MCPE** (Behavior Pack).
4. Vào **Settings → World → Resource Packs** và kích hoạt **Shopkeeper MCPE** (Resource Pack).
5. Chọn ngôn ngữ mong muốn trong phần ngôn ngữ của Minecraft — giao diện addon tự theo ngôn ngữ hệ thống (36 ngôn ngữ được hỗ trợ).
6. Trong world, dùng item **Tool** (`shopkeeper:tool`) để mở menu: spawn NPC, mở Shop Manager, import công thức, v.v.

> **Lưu ý khi nâng cấp từ bản cũ:** sau khi import bản mới, vào **Shop Manager → Storage diagnostics/recovery** để kiểm tra các box được đánh dấu `UNAVAILABLE` (nếu có) và khôi phục khi đang đứng gần vị trí kho đã lưu. Addon **không** tự spawn entity thay thế khi chưa truy cập được kho.

---

## Cấu trúc dự án

```
Shopkeeper/
├── Shopkeeper Behavior Pack/
│   ├── manifest.json                  # BP manifest, version 1.3.1, engine 1.26.32
│   ├── entities/                      # storage_entity, mailbox_entity, balo_entity
│   ├── items/                         # tool, balo
│   └── scripts/
│       ├── main.js                    # entry point, UI & điều phối
│       ├── storage.js                 # storage engine, directory, status API, merge
│       ├── mailbox.js                 # mailbox reward & delivery
│       ├── shulker.js                 # shulker read/write & cache
│       ├── serialize.js               # serialize / localization helpers
│       ├── logger.js                  # logging có cấu hình
│       ├── balo.js                    # balo inventory
│       └── extensions/
│           ├── folderSetUi.js, fsetCore.js   # folder / folder set
│           ├── policyStore.js, policyAdminUi.js  # policy system
│           ├── shopFeatures.js        # level, stock, season, quest, discount
│           ├── mailboxUi.js           # mailbox UI
│           ├── forms.js, forms.d.ts   # ChestFormData helper
│           ├── constants.js, typeIds.js, itemIdConfig.js
├── Shopkeeper Resource Pack/
│   ├── manifest.json                  # RP manifest, version 1.5.1
│   ├── texts/                         # 36 file .lang + languages.json
│   ├── ui/                            # server forms & chest UI
│   ├── textures/                      # item & UI textures
│   └── models/entity/                 # balo model
├── docs/specs/                        # thiết kế kỹ thuật
├── LICENSE                            # MIT — copyright (c) 2026 ILwHee
└── Shopkeeper Behavior Pack.mcaddon   # artifact đóng gói sẵn
```

---

## Build từ mã nguồn

Artifact `.mcaddon` thực chất là file ZIP chứa hai thư mục pack. Để build lại sau khi sửa source:

```bash
cd /path/to/Shopkeeper
rm -f /tmp/shopkeeper.mcaddon
zip -r -q /tmp/shopkeeper.mcaddon \
  "Shopkeeper Behavior Pack" \
  "Shopkeeper Resource Pack" \
  -x "*.DS_Store" "*/node_modules/*"
mv /tmp/shopkeeper.mcaddon "Shopkeeper Behavior Pack.mcaddon"
unzip -t "Shopkeeper Behavior Pack.mcaddon" | tail -2
```

Kiểm tra nhanh sau khi build:

```bash
unzip -p "Shopkeeper Behavior Pack.mcaddon" \
  "Shopkeeper Behavior Pack/manifest.json" | python3 -m json.tool
```

---

## Storage & khôi phục

Storage dùng cơ chế **persistent directory** lưu trong Dynamic Property với prefix riêng `db:storage-dir:<nameKey>`, tách biệt khỏi dữ liệu `db:shop:*` để không làm hỏng segmented DP / write-behind. Mỗi `nameKey#box` lưu `dimensionId`, `entityId`, `location`, trạng thái primary/legacy-unresolved/conflict.

- Khi chunk unload hoặc world restart, addon **không** coi "không thấy entity" là "kho rỗng": trạng thái `UNAVAILABLE`/`CONFLICT` được giữ nguyên, UI không mở form chọn item mới, không spawn entity thay thế.
- `entityId` chỉ là gợi ý; định danh ổn định là **tag + box**, tự rebind khi ID đổi sau restart.
- Khi có nhiều entity cùng tag, primary được chọn theo directory; item **chỉ** chuyển sang đúng slot tương ứng khi slot đích trống. Slot có xung đột được giữ lại và ghi log, không tự gộp/mất item.
- World cũ chưa có directory được migration an toàn: DP có item nhưng không thấy entity → đánh dấu `legacyUnresolved`, không xoá DP, không tự tạo entity.

**Khôi phục thủ công:** mở **Shop Manager → Storage diagnostics** (ô 53), chọn box cần xử lý. Addon chỉ thử lại khi player đứng gần vị trí đã lưu (bán kính ~160 block) và chunk đã load — không dùng ticking-area tự động cho mọi kho.

---

## Chính sách sử dụng mã nguồn

Mã nguồn trong repository này được phát hành theo giấy phép **MIT License** ([xem file LICENSE đầy đủ](./LICENSE)). Nói một cách đơn giản, bạn được phép:

| Quyền | Cho phép? |
|---|---|
| Sử dụng (use) | ✅ Có |
| Sao chép (copy) | ✅ Có |
| Chỉnh sửa (modify) | ✅ Có |
| Gộp vào dự án khác (merge) | ✅ Có |
| Xuất bản / đăng tải lại (publish/distribute) | ✅ Có |
| Cấp phép lại (sublicense) | ✅ Có |
| **Thương mại hoá / bán (sell) — kể cả bán lại bản đã chỉnh sửa** | ✅ **Có** |
| Dùng riêng, không công khai (private use) | ✅ Có |

**Điều kiện duy nhất:** giữ nguyên thông báo bản quyền và thông báo cấp phép (copyright notice và permission notice) trong mọi bản sao hoặc phần đáng kể của phần mềm.

**Không có bảo hành:** phần mềm được cung cấp "nguyên trạng" (AS IS), không bảo hành dưới bất kỳ hình thức nào. Chi tiết đầy đủ nằm trong file `LICENSE`.

Bạn **không cần xin phép** để dùng cho mục đích thương mại, để bán, hay để tích hợp vào sản phẩm của mình — chỉ cần tuân thủ điều kiện giữ thông báo bản quyền nêu trên.

---

## Giấy phép (License)

Dự án này được cấp phép theo **MIT License**.

```
MIT License

Copyright (c) 2026 ILwHee

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Bản đầy đủ, không rút gọn: [`LICENSE`](./LICENSE).

---

## Tác giả & liên hệ

- **Ký tên / Copyright holder:** `ILwHee`
- **Kho mã nguồn:** https://github.com/Datkiri/Shopkeeper
- **Kênh hướng dẫn:** https://youtube.com/@Datkiri001

Nếu bạn phát hiện lỗi hoặc có đóng góp, hãy mở issue hoặc pull request trên repository. Mọi đóng góp đều được chấp nhận theo cùng giấy phép MIT nêu trên.

---

*© 2026 ILwHee. Được cấp phép theo MIT License — sử dụng tự do, kể cả thương mại hoá.*
