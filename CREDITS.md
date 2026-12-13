# Credits / Ghi nhận nguồn mã nguồn mở

## Chest UI

Addon này sử dụng và đã **chỉnh sửa** hệ thống giao diện **Chest UI** (biến Action Form thành giao diện rương 27/54 ô) từ repository:

- Nguồn: https://github.com/Herobrine643928/Chest-UI.git
- Tác giả gốc (Original pack): [LeGend077](https://github.com/LeGend077)
- Người duy trì (Maintained by): [Herobrine64](https://discord.com/users/330740982117302283) và [LeGend077](https://discord.com/users/695712100072292482)
- Pattern function bởi: [Aex66](https://github.com/Aex66)
- Giấy phép: **Creative Commons Attribution 4.0 International (CC BY 4.0)** — xem bản đầy đủ tại https://creativecommons.org/licenses/by/4.0/

**Cảm ơn Herobrine64, LeGend077 và Aex66** đã chia sẻ công cụ tuyệt vời này.

### Phần được sử dụng / chỉnh sửa

Các file sau có nguồn gốc từ Chest UI và đã được điều chỉnh để hoạt động trong Shopkeeper (thêm size tuỳ biến, custom content, integration với policy/shop, cập nhật type ID theo phiên bản Minecraft):

- `Shopkeeper Behavior Pack/scripts/extensions/forms.js`
- `Shopkeeper Behavior Pack/scripts/extensions/constants.js`
- `Shopkeeper Behavior Pack/scripts/extensions/typeIds.js`
- `Shopkeeper Resource Pack/ui/chest_server_form.json`, `chest_inventory_system.json`, `furnace_server_form.json`
- `Shopkeeper Resource Pack/textures/ui/*` (nền và icon liên quan)

### Hỗ trợ nhiều phiên bản Minecraft

`typeIds.js` (ánh xạ type ID → ID nội bộ dùng để render item trong Chest UI) được lấy từ các commit tương ứng của repository Chest UI:

| Bản Minecraft | Commit gốc |
|---|---|
| Bedrock 1.26.20 | `24f76f7` |
| Bedrock 1.26.30 | `b5397cd` |
| Bedrock 1.26.40 | `115d95c` |
| Bedrock 1.26.50 | fork [`AdemonG1tHub/Chest-UI`](https://github.com/AdemonG1tHub/Chest-UI.git) commit `d2771a8` ("update typeids for v26.50") — **cảm ơn AdemonG1tHub** đã cập nhật bảng type ID cho bản 26.50. |
| Bedrock 1.26.60 | **Tự fork** từ dữ liệu registry [`PrismarineJS/minecraft-data`](https://github.com/PrismarineJS/minecraft-data) (`bedrock/1.26.60/items.json`), đối chéo với [`NiclasOlofsson/MiNET`](https://github.com/NiclasOlofsson/MiNET) (BDS `items-runtime.json`, tag `v1.26.60.30`). |
| Bedrock 1.26.70 | **Tự fork** từ [`PrismarineJS/minecraft-data`](https://github.com/PrismarineJS/minecraft-data) branch `bedrock_1_26_70` (`data/bedrock/1.26.70/items.json`). |

> Repo gốc và các fork công khai của Chest UI **chưa có** bảng type ID cho 26.60/26.70. Hai bản này được tự sinh từ registry Bedrock thật (PrismarineJS, giấy phép MIT), map aux vẫn giữ từ bản 26.50 của Chest UI (CC BY 4.0). File sinh ra nằm trong `build/typeids/`. **Cảm ơn PrismarineJS và NiclasOlofsson** đã cung cấp dữ liệu registry mở.

### Cơ chế ID/aux khi cài nhiều add-on

Logic offset custom item (ngưỡng 850, admin override) được đối chiếu từ [issue #53/#55 của Chest UI](https://github.com/Herobrine643928/Chest-UI/issues/55) và add-on [Texture Debug](https://github.com/world-class-engineers/mcbe-texture-debug) của **world-class-engineers** (MIT) — công cụ đo runtime texture ID thực. **Cảm ơn world-class-engineers, joeskeen và cộng đồng Chest UI** đã tài liệu hoá cơ chế dịch ID.

Mỗi file `.mcaddon` trong mục Releases được đóng gói với `typeIds.js` của đúng bản tương ứng. Xem thêm trong [README](./README.md#nhiều-bản-minecraft).

---

Phần mã còn lại của Shopkeeper được cấp phép theo **MIT License** (`LICENSE`, copyright 2026 ILwHee). Việc ghi nhận ở trên không làm thay đổi giấy phép MIT của phần mã do Shopkeeper phát triển; nó chỉ đáp ứng điều kiện attribution của CC BY 4.0 cho phần mã mượn từ Chest UI.
