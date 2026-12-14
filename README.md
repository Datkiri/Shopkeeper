# Shopkeeper MCPE

Một addon cửa hàng (shop/trade system) hoàn chỉnh cho **Minecraft Bedrock Edition**, cho phép tạo NPC bán vật phẩm, quản lý kho hàng, công thức chế tạo, đơn hàng mỗi ngày, hòm thư (mailbox), chính sách/giảm giá và nhiều tính năng quản trị — với giao diện đa ngôn ngữ.

| | |
|---|---|
| **Phiên bản Behavior Pack** | `1.4.0` |
| **Phiên bản Resource Pack** | `1.6.0` |
| **Giao diện** | **ActionForm (mặc định)** hoặc Chest UI — đổi bằng `/e:ui <actionform\|chest\|status>` |
| **Engine tối thiểu** | Minecraft Bedrock `1.26.32` |
| **Script API** | `@minecraft/server` `2.9.0` (bản chính thức / stable), `@minecraft/server-ui` `2.1.0` |
| **Ngôn ngữ giao diện** | 36 ngôn ngữ (`en_US`, `vi_VN`, `zh_CN`, `ja_JP`, `ko_KR`, `ru_RU`, …) |
| **License** | [MIT](./LICENSE) — cho phép mọi quyền, kể cả thương mại hoá |
| **Tác giả / ký tên** | `ILwHee` |
| **Kho mã nguồn** | https://github.com/Datkiri/Shopkeeper |

> **Credit:** Hệ thống giao diện rương (Chest UI) trong addon được mượn và chỉnh sửa từ [Chest-UI](https://github.com/Herobrine643928/Chest-UI.git) của Herobrine64 & LeGend077 (CC BY 4.0) — **cảm ơn tác giả rất nhiều!** Xem chi tiết trong [CREDITS.md](./CREDITS.md).

---

## Tính năng chính

- **Hệ thống cửa hàng & NPC** — tạo shop theo tag, tuỳ biến tên NPC, dùng Tool item để import công thức từ rương/barrel/shulker box và gán vào NPC.
- **Giao diện giao dịch nâng cao** — bán item, nguyên liệu, số lượng, giới hạn tồn kho (`stock`), mức (`level`), mùa (`season`), sự kiện (`event`) và tỉ lệ thành công.
- **Chế tạo hàng loạt (craft multiple)** — nhận thưởng qua mailbox, chia theo `maxAmount` của Bedrock để tránh mất item khi stack.
- **Folder / Folder Set** — tổ chức nhiều trade thành nhóm, hỗ trợ folder lồng nhau, deco layout và quản lý storage reference an toàn.
- **Chính sách & cấu hình dùng lại (policy)** — thư viện policy cho shop, offer, event/calendar; gán hàng loạt, clone, chỉnh sửa, restock.
- **Đơn hàng mỗi ngày (daily order)** — yêu cầu item, tiến độ, phần thưởng, "Today's Special" giảm thêm 10%.
- **Mailbox** — nhận thưởng/host recipient, giao diện admin riêng.
- **Shulker box** — đọc/ghi nội dung shulker vào storage, cache có hạn; bundle/shulker lồng nhau được serialize preview tới 3 cấp.
- **Trade DP an toàn cho shop lớn** — cây trade tự phân đoạn khi vượt ngưỡng Dynamic Property, ghi parts mới trước rồi mới publish, dọn generation cũ; shop cũ đọc nguyên dạng, lần ghi tiếp theo mới tự chuyển. Không mất shop khi ghi giữa chừng lỗi.
- **Kho bền vững (storage)** — directory lưu metadata theo `nameKey#box` (dimension, entity id, vị trí, primary, conflict), phân biệt `FOUND / EMPTY / UNAVAILABLE / CONFLICT`, chống tạo entity trùng khi chunk unload, merge duplicate an toàn theo đúng slot, migration cho world cũ. Xem thêm [Storage diagnostics](#storage--khôi-phục) trong Shop Manager.
- **Quản trị (Shop Manager)** — thêm/xoá shop, cleanup storage, diagnostics & recovery, spawn egg NPC.
- **Đa ngôn ngữ** — 36 file `.lang`, dễ thêm bản dịch mới.
- **Hai giao diện trong một addon** — **ActionForm (mặc định)** và Chest UI; admin đổi lúc chơi, lựa chọn lưu trong Dynamic Property. Xem [Chuyển giao diện](#chuyển-giao-diện).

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

## Nhiều bản Minecraft

Script API của Bedrock **không có** hàm nào để đọc số phiên bản game tại runtime (`SystemInfo` chỉ có `memoryTier`). Vì vậy addon được phát hành thành **nhiều file riêng**, mỗi file nhúng đúng bảng `typeIds.js` (ánh xạ type ID → ID nội bộ để render item trong Chest UI) của bản Minecraft tương ứng:

> **Lưu ý về tên file:** số trong tên file (`1.26.40`, `1.26.50`, …) chỉ định **bảng typeIds** được nhúng (để icon đúng với registry của bản đó). Nó **không** phải engine tối thiểu. Tất cả 4 file đều dùng chung `min_engine_version = 1.26.32` vì Script API `@minecraft/server@2.9.0` yêu cầu engine đó. Nói cách khác: bạn cần Bedrock **≥ 1.26.32** để import bất kỳ file nào. Nếu máy bạn cũ hơn 1.26.32, hãy cập nhật Bedrock trước.

| File | Bảng typeIds gốc | Dùng khi |
|---|---|---|
| `Shopkeeper-Bedrock-1.26.40.mcaddon` | Bedrock **1.26.40** | commit `115d95c` |
| `Shopkeeper-Bedrock-1.26.50.mcaddon` | Bedrock **1.26.50** | fork `AdemonG1tHub/Chest-UI` commit `d2771a8` |
| `Shopkeeper-Bedrock-1.26.60.mcaddon` | Bedrock **1.26.60** | **tự fork** — registry `minecraft-data/bedrock/1.26.60` |
| `Shopkeeper-Bedrock-1.26.70.mcaddon` | Bedrock **1.26.70** | **tự fork** — registry `minecraft-data/bedrock/1.26.70` (branch `bedrock_1_26_70`) |

Không có bản cho engine **dưới 1.26.32**: các bản đó không có script module `@minecraft/server` 2.9.0 mà addon cần, nên pack sẽ không load được — mọi artifact phát hành đều yêu cầu Bedrock **1.26.32+**.

Chọn đúng file theo phiên bản Bedrock đang chạy rồi import như hướng dẫn ở trên. Dùng nhầm bản vẫn chạy bình thường, nhưng một số item/block thêm mới có thể hiển thị sai icon trong Chest UI.

> Bản 1.26.50 bỏ các `*_double_slab` (Bedrock đã gỡ), nên bảng typeIds của bản này ít entry hơn nhưng vẫn đầy đủ item đang dùng.

**Về 2 bản tự fork (1.26.60 / 1.26.70):** repo gốc và các fork của Chest UI **chưa có** typeIds cho 2 bản này. Mình tự sinh bảng ID từ dữ liệu registry Bedrock thật:
- **Nguồn ID**: [`PrismarineJS/minecraft-data`](https://github.com/PrismarineJS/minecraft-data) — `data/bedrock/1.26.60/items.json` (2080 entry) và branch `bedrock_1_26_70` → `data/bedrock/1.26.70/items.json` (2109 entry). Đối chéo với [`NiclasOlofsson/MiNET`](https://github.com/NiclasOlofsson/MiNET) (BDS `items-runtime.json`, tag `v1.26.60.30`) — **97% entry khớp**, xác nhận ID đáng tin.
- Map **aux** (`typeIdToDataId`) giữ nguyên từ bản 26.50 (bảng này ổn định qua các bản).
- File kết quả lưu tại `build/typeids/typeIds-1.26.{60,70}.js` để build lại. Có block mới như `disc_press`, `ice_crystal`, `icicle` (26.60) và `brittle_ice`, `calcite_*`, `packed_ice_bricks`, `snow_bricks`, `chiseled_soulshale` (26.70).

### Vì sao icon bị lệch khi cài thêm add-on (cơ chế ID/aux)

Chest UI không truyền tên item vào form mà truyền **một con số duy nhất**: `finalID = itemID × 65536 + aux`. UI tách lại: phần nguyên là *numeric texture ID* để `beacon.item_renderer` vẽ icon, phần dư là **aux (data value)** để chọn biến thể (màu giường, cờ, thuốc…). Bảng `typeIds.js` ánh xạ `minecraft:<item> → itemID` và `→ itemID + aux/65536`.

Bedrock gán texture ID **động**. Khi bạn cài add-on có custom item, các item đó được chèn vào danh sách ID từ ngưỡng **850** (bản 1.26.x; trước đây là 256), đẩy mọi vanilla item có ID ≥ 850 lên đúng bằng số item custom. **Block dùng ID âm nên không bị dịch.** Đây là lý do icon (đặc biệt là spears, bundles, apple, end crystal…) bị lệch sau khi cài thêm add-on — không phải lỗi bảng typeIds.

Addon xử lý thế nào (`scripts/extensions/itemIdConfig.js`):
- Item có ID **< 850** (gồm cả block ID âm và item vanilla cũ như giường/cờ/thuốc) → **giữ nguyên**, không cộng offset.
- Item có ID **≥ 850** → cộng thêm `offset = số custom item`.
- `offset` tự động đếm qua `ItemTypes.getAll()`/`BlockTypes.getAll()` lúc world load; nếu add-on khác giấu item khỏi creative khiến detect sai, admin có thể đặt thủ công.

**Override thủ công (admin):**
```
/scriptevent ecraft:custom_item_offset <số custom item>
/scriptevent ecraft:custom_item_offset 0      # xóa override, về auto-detect
```
Ví dụ world có 4 custom item (kể cả item ẩn) → `/scriptevent ecraft:custom_item_offset 4`. Giá trị lưu trong DP `db:chestui-custom-item-offset`.

> **Giới hạn:** Script API Bedrock **không có** hàm đọc numeric texture ID lúc runtime, nên đây là ước lượng bằng số lượng custom item. Nếu icon vẫn lệch dù đã đúng số, dùng add-on [Texture Debug](https://github.com/world-class-engineers/mcbe-texture-debug) để tra cứu ID thực trong world của bạn rồi chỉnh bảng typeIds cho đúng bản. Đây là vấn đề chung của cộng đồng Chest UI ([issue #53](https://github.com/Herobrine643928/Chest-UI/issues/53), [#55](https://github.com/Herobrine643928/Chest-UI/issues/55)).

---

## Hướng dẫn sử dụng

### Quyền admin (`admin` tag)

Hầu hết thao tác thiết lập và quản trị yêu cầu người chơi có tag **`admin`** (phân biệt chữ hoa/thường, viết thường: `admin`). Gán tag bằng lệnh Bedrock chuẩn trước khi dùng:

```
/tag @s add admin
```

Người chơi **không có** tag `admin` chỉ có thể mở shop để giao dịch/mua, không thấy các tuỳ chọn thiết lập, xoá hay quản trị. Riêng nút **View Storage** (lấy item ra khỏi kho) trong Shop Manager chỉ dành cho admin — player thường vẫn thấy nút nhưng có ghi chú `(admin only)` và sẽ bị từ chối nếu bấm. Quyền được **kiểm tra lại tại thời điểm thực thi**, không chỉ lúc mở form.

### Công cụ Tool (`shopkeeper:tool`)

Tool là item chính để thiết lập shop. Cấp cho chính mình (hoặc admin khác) bằng:

```
/give @s shopkeeper:tool
```

Các thao tác với Tool:

| Hành động | Kết quả |
|---|---|
| **Cầm Tool, click chuột phải (dùng item)** | Mở **Tool Menu** (xem bảng bên dưới). |
| **Cầm Tool, click vào NPC chưa có shop** | Mở form **Shop Setup**: chọn loại shop + nhập tag → tạo shop/gán NPC. |
| **Cầm Tool, click vào NPC đã có shop** | Vào chế độ import công thức (xem mục **Import công thức từ rương** bên dưới). |
| **Cầm Tool + ngồi xuống (`isSneaking`) click NPC** | Bỏ qua mở UI shop (hữu ích khi cần thao tác khác). |

> Tool chỉ có tác dụng với player có tag `admin`. NPC dùng là entity `minecraft:npc` (lấy qua ô **NPC Spawn Egg** trong Tool Menu hoặc spawn bằng lệnh).

**Tool Menu** (5 nút):

| Nút | Chức năng |
|---|---|
| **NPC Spawn Egg** | Cho vào inventory 1 `minecraft:npc_spawn_egg` để spawn NPC làm cửa hàng. |
| **Shop Manager** | Mở danh sách toàn bộ shop đã tạo. |
| **Add item using chest** | Bắt đầu/chuẩn bị import công thức từ container (xem bên dưới). |
| **Open** (Mailbox) | Mở hòm thư của chính mình để nhận thưởng. |
| **Manage player mailboxes** | Giao diện admin quản lý hòm thư người chơi. |

**Shop Setup** — khi dùng Tool click NPC mới, điền:

- **Select shop type:** `Item` (shop 1 mặt hàng), `Folder` (thư mục chứa nhiều mặt hàng/con), `Folder Set` (lưới 54 slot, 45 set/trang).
- **Enter shop tag:** tên định danh, **chỉ dùng chữ cái a–z, A–Z, số 0–9 và dấu gạch dưới `_`** (regex `^[a-zA-Z0-9_]+$`). Tag cuối cùng gán cho NPC có dạng `shopkeeper:<tag>:<loại>`.
- Sau khi tạo: shop `Item` mở ngay form chọn item bán; shop `Folder Set` mở ngay UI đặt item; shop `Folder` chỉ tạo cây rỗng để thêm con sau.

---

### Danh sách lệnh

Tất cả lệnh dưới đây là **custom command** (`/…`) hoặc **scriptevent** (`/scriptevent …`) của Bedrock. Lệnh `/e:*` được đăng ký lúc world startup; nếu gõ lệnh không nhận diện được, hãy đảm bảo Behavior Pack đã được bật và (nếu client yêu cầu) bật Experimental Features/Beta APIs rồi **rejoin world**.

#### 1. `/e:ecraft`

| | |
|---|---|
| **Mô tả** | Mở giao diện shop **Ecraft** (một Folder shop dựng sẵn, tag `ecraft`). |
| **Quyền** | `Any` — mọi người chơi dùng được. |
| **Hành vi** | Nếu chưa có root `ecraft`, tạo mới với `shop_type: "folder"`. Nếu root cũ bị sai/thiếu `shop_type`, tự chuẩn hoá về `folder` (backfill — giữ nguyên children, storage offset và mọi field khác). Chỉ mở UI sau khi lưu dữ liệu thành công. |
| **Cách dùng** | Gõ `/e:ecraft` trong chat. Mở ra `folderUi(player, "ecraft", "")`. |
| **Lưu ý** | Root `ecraft` luôn là folder, kể cả khi nó có đúng 1 mặt hàng — điều này tránh rơi vào heuristic "item shop" của bản cũ. Dùng để tránh phải spawn NPC riêng cho shop dùng chung này. |

#### 2. `/e:manager`

| | |
|---|---|
| **Mô tả** | Mở **Shop Manager** — xem và quản lý tất cả shop đã tạo. |
| **Quyền** | `Admin` — chỉ player có quyền admin mới dùng được lệnh này (xem [Quyền admin](#quyền-admin-admin-tag)). |
| **Cách dùng** | Gõ `/e:manager`, hoặc vào Tool Menu → **Shop Manager**. |
| **Giao diện** | Chest 54 ô, mỗi trang 28 shop (4×7). Mỗi shop hiển thị loại: `[Item]` (emerald), `[Folder]` (chest), `[Folder Set]` (ender_chest) kèm NameKey, số con. |

Các ô điều khiển trong Shop Manager:

| Ô | Nút | Chức năng |
|---|---|---|
| 46 | Manage player mailboxes *(admin)* | Quản lý hòm thư người chơi. |
| 47 | Back | Quay lại menu trước. |
| 48 | Search | Tìm shop theo tên/NameKey (modal nhập chuỗi). |
| 49 | Config Library *(admin)* | Thư viện policy (shop/offer/event) — tạo, clone, gán, restock. |
| 50 / 52 | Prev / Next | Chuyển trang danh sách shop. |
| 51 | Clean Storage *(admin)* | Gộp entity storage trùng và xoá entity rác; báo số entity đã dọn. |
| 53 | Storage diagnostics *(admin)* | Kiểm tra/khôi phục kho không truy cập được (`UNAVAILABLE`/`CONFLICT`). |
| 1–28 (lưới 4×7) | Bấm vào 1 shop | Mở menu hành động của shop đó (xem bên dưới). |

**Menu hành động của 1 shop** (khi bấm vào shop trong Manager):

- **Open shop (player view)** — mở shop dưới góc nhìn người mua.
- **View Storage (raw shop items)** — xem nội dung kho thô theo từng slot.
- **DELETE THIS SHOP (permanent)** — xoá vĩnh viễn: bản quyết định có hộp thoại xác nhận; xoá toàn bộ JSON data **và** mọi storage entity liên quan, **không thể hoàn tác**.

#### 3. `/e:migrate_entities` *(admin)*

| | |
|---|---|
| **Mô tả** | Gộp các **entity storage cũ** (mỗi trade dùng riêng 1 entity) thành kho tập trung tối đa 255 slot/block (`getFreeOffset`), tối ưu số entity. |
| **Quyền** | `Admin`. |
| **Cách dùng** | Gõ `/e:migrate_entities` trong chat. Chạy bất đồng bộ, gửi tiến độ qua chat. |
| **Quy trình** | Với mỗi shop: đọc item từ storage cũ → tính offset trống mới → copy sang kho chính → `flushAndVerify` → lưu root → chỉ sau khi thành công mới xoá storage cũ. Nếu bất kỳ bước nào lỗi, **khôi phục reference và giữ storage cũ để phục hồi** (rollback). |
| **Thông báo** | `§e[Shopkeeper] Merging entities (Migration)...` → `§a[Shopkeeper] Completed merging %s old storage entities!` → nếu có shop lỗi: `§eCould not migrate %s shop(s). Old storage was retained for recovery.` |
| **Khuyến nghị** | Backup world trước khi chạy. Dùng khi world có nhiều storage entity rời rạc từ bản cũ; không cần chạy trên world mới. |

#### 4. `/e:ui` *(admin)*

| | |
|---|---|
| **Mô tả** | Đổi giao diện đang dùng giữa **ActionForm** và **Chest UI**, hoặc xem giao diện hiện tại. |
| **Quyền** | `Admin` (op) **và** tag `admin`. Không cần bật cheats (`cheatsRequired: false`). |
| **Cách dùng** | `/e:ui actionform` · `/e:ui chest` · `/e:ui status`. Tham số là enum `e:ui_mode` (đăng ký bằng `registerEnum` trước khi đăng ký lệnh) nên có autocomplete; giá trị không phân biệt hoa/thường. |
| **Lưu** | Dynamic Property `shopkeeper:ui-mode`, giữ nguyên qua reload/join lại. |
| **Thông báo** | Admin nhận kết quả qua chat; các admin khác đang online nhận broadcast khi chế độ đổi. |

> Trước bản này việc đổi giao diện chạy qua `/scriptevent shopkeeper:ui` — scriptevent đã được bỏ hẳn, dùng `/e:ui` thay thế.

#### 5. Các lệnh `/scriptevent` (chỉ admin)

Scriptevent là cơ chế lệnh của Script API Bedrock, dùng để gọi các tác vụ tiện ích không có custom command riêng.

| Lệnh | Chức năng |
|---|---|
| `/scriptevent namespace:<name> <link>` | Mở trực tiếp UI của một shop/node theo đường dẫn. `<name>` = NameKey của shop, `<link>` = đường dẫn node (vd `fset_1/3` cho set slot). Dùng để share/tester một trade cụ thể mà không cần click qua nhiều màn hình. Handler trong `main.js` chỉ chấp nhận id bắt đầu bằng `namespace:`. Ví dụ lấy được từ lore của Folder Set: `/scriptevent namespace:myshop fset_1/3`. |

> Lệnh scriptevent ở trên kiểm tra tag `admin` ở handler tương ứng; player thường gọi sẽ bị bỏ qua.

### Chuyển giao diện

Addon chứa **cả hai** giao diện trong cùng một BP/RP. Admin chọn giao diện đang dùng bằng lệnh:

| Lệnh | Chức năng |
|---|---|
| `/e:ui actionform` | Chuyển sang ActionForm (form nút bấm). **Item bán** và **nguyên liệu** chọn bằng cách cầm item + right-click; các luồng admin khác cần lấy item từ túi (tạo trade, đặt item vào slot Folder Set, thay nguyên liệu từ giao diện Chest UI) mở danh sách ActionForm phân trang thay cho lưới 54 slot. |
| `/e:ui chest` | Chuyển về Chest UI. |
| `/e:ui status` | Báo giao diện hiện tại, không thay đổi. |

- **Mặc định**: `actionform` **cho world chưa từng lưu DP**. World đã lưu `chest` hoặc `actionform` trước đó **giữ nguyên lựa chọn cũ** — nâng cấp addon không làm đổi giao diện đang dùng.
- **Lưu**: Dynamic Property `shopkeeper:ui-mode` — giữ nguyên qua reload world / join lại. Giá trị lạ/corrupt tự động đặt lại `actionform`.
- **Yêu cầu**: tag `admin`. Player thường bị từ chối; giá trị không phân biệt hoa/thường.
- **Cheats tắt**: `/e:ui` là custom command khai báo `cheatsRequired: false` nên op vẫn dùng được khi world tắt cheats. Ngoài ra vẫn có nút **"Giao diện"** trong form **Settings** của một trade (admin) — nút này gọi cùng hàm `setUiMode()` và cũng kiểm tra `admin`.
- Admin nhận thông báo chế độ khi join world và khi có admin khác đổi chế độ (`player.sendMessage`, không dùng title/actionbar).
- Ở chế độ ActionForm, node Folder Set được hiển thị như thư mục thường và lore `UI: /scriptevent namespace:…` bị bỏ.

### Tạo nhanh NPC trade

`/scriptevent shopkeeper:spawn_trade_npc` (admin, **không cần argument**) — spawn NPC `minecraft:npc` ngay tại chân admin (toạ độ làm tròn tới tâm block) rồi mở ngay form setup shop: chọn loại **item / folder / folder set**, nhập tag. Form này chính là luồng dùng khi bấm Tool vào NPC, nên quy tắc tag (`^[a-zA-Z0-9_]+$`), giữ `shop_type` của shop có sẵn và cấu trúc root trade giữ nguyên. Nếu spawn thất bại (chunk/chặn…), addon gửi thông báo lỗi và **không mở form**. Lệnh scriptevent cần cheats; khi cheats tắt vẫn dùng Tool item như bình thường.

---

### Import công thức từ rương (chest → shop)

Cách nhanh để tạo trade với đầy đủ 10 item (1 item bán + 9 nguyên liệu) từ một container có sẵn:

1. Đặt item vào rương/barrel/shulker box theo đúng thứ tự: **slot 0 = item bán, slot 1–9 = nguyên liệu** (tối đa 10 item đầu).
2. Cầm Tool, mở **Tool Menu → Add item using chest** (lần đầu chuyển sang trạng thái chờ container; nút sẽ hiện thêm dòng "click here to cancel" để huỷ).
3. Click chuột phải vào cái rương chứa item → hiện thông báo "Recipe copied. Now click the NPC shop where you want to add it."
4. Cầm Tool click vào NPC của shop cần thêm → trade được gán vào (hiện "Add trade" / "Cancel import"). Để huỷ, mở lại Tool Menu bấm nút **Add item using chest** đang hiện "cancel hint".

---

### Giao dịch & chế tạo (người chơi)

1. **Mở shop:** click phải vào NPC (không cần Tool, không cần admin). Shop `Item` mở thẳng giao diện chế tạo; `Folder` mở danh sách để chọn; `Folder Set` mở lưới 54 ô.
2. **Chọn mặt hàng:** trong shop dạng folder, bấm vào item muốn mua/chế tạo.
3. **Chế tạo:** giao diệntrade hiển thị item bán + nguyên liệu, số lượng có thể craft, và các điều kiện (level, tồn kho, mùa, sự kiện, giảm giá). Bấm nút chế tạo để nhận item (thưởng được gửi qua **Mailbox** nếu inventory đầy).
4. **Craft nhiều:** addon tự chia theo `maxAmount` của Bedrock và staged reward qua mailbox — không mất item khi stack vượt ngưỡng.
5. **Daily Order:** trong trade có bật đơn hàng, bấm **Daily Order** để xem yêu cầu/tiến độ và bấm **Deliver Items** để nộp; hoàn thành sẽ nhận thưởng. "Today's Special" giảm thêm 10% nguyên liệu cho mặt hàng được chọn trong ngày.
6. **Nhận thưởng:** mở **Tool Menu → Open** (admin) hoặc hòm thư tương ứng để lấy item từ mailbox.

---

### Khắc phục sự cố nhanh

| Triệu chứng | Nguyên nhân / cách xử lý |
|---|---|
| Gõ `/e:*` không nhận diện lệnh | Behavior Pack chưa bật, hoặc cần bật Experimental Features rồi rejoin world. |
| Tool click NPC không mở form | Player chưa có tag `admin` → `/tag @s add admin`. |
| Shop báo "kho chưa truy cập được" | Chunk chưa load / entity kho chưa truy cập được → đi lại gần vị trí kho, mở **Shop Manager → Storage diagnostics (ô 53)** để recover. Addon **không** tự spawn kho mới. |
| Nhiều storage entity trùng / kho lộn xộn | Vào **Shop Manager → Clean Storage (ô 51)** để gộp; với world cũ nhiều entity rời rạc dùng `/e:migrate_entities`. |
| Item thưởng không vào inventory | Kiểm tra **Mailbox** — reward tự động gửi qua hòm thư khi inventory đầy. |
| Bấm lấy item từ kho nhưng túi đầy / báo "đang thao tác" | Giao dịch kho được bảo vệ: túi đầy → item được **trả lại đúng slot cũ** (không mất, không nhân đôi); thao tác trùng lặp trong cùng 1 tick trả `BUSY`. Đợi một nhịp rồi thử lại, hoặc dọn túi. |

---

## Cấu trúc dự án

```
Shopkeeper/
├── Shopkeeper Behavior Pack/
│   ├── manifest.json                  # BP manifest, version 1.4.0, engine 1.26.32
│   ├── entities/                      # storage_entity, mailbox_entity
│   ├── items/                         # tool
│   └── scripts/
│       ├── main.js                    # entry point, UI & điều phối
│       ├── storage.js                 # storage engine, directory, status API, merge
│       ├── mailbox.js                 # mailbox reward & delivery
│       ├── shulker.js                 # shulker read/write & cache
│       ├── serialize.js               # serialize / localization helpers
│       ├── logger.js                  # logging có cấu hình
│       └── extensions/
│           ├── folderSetUi.js, fsetCore.js   # folder / folder set
│           ├── policyStore.js, policyAdminUi.js  # policy system
│           ├── shopFeatures.js        # level, stock, season, quest, discount
│           ├── mailboxUi.js           # mailbox UI
│           ├── forms.js, forms.d.ts   # ChestFormData helper
│           ├── constants.js, typeIds.js, itemIdConfig.js
├── Shopkeeper Resource Pack/
│   ├── manifest.json                  # RP manifest, version 1.6.0
│   ├── texts/                         # 36 file .lang + languages.json
│   ├── ui/                            # server forms & chest UI
│   └── textures/                      # item & UI textures
├── docs/specs/                        # thiết kế kỹ thuật
├── LICENSE                            # MIT — copyright (c) 2026 ILwHee
├── CREDITS.md                         # credit Chest UI (CC BY 4.0) + bản typeIds
├── Shopkeeper Behavior Pack.mcaddon   # artifact mặc định
├── Shopkeeper-Bedrock-1.26.40.mcaddon  # bản cho Bedrock 1.26.40
├── Shopkeeper-Bedrock-1.26.50.mcaddon  # bản cho Bedrock 1.26.50 (typeIds từ fork)
├── Shopkeeper-Bedrock-1.26.60.mcaddon  # bản cho Bedrock 1.26.60 (typeIds tự fork)
├── Shopkeeper-Bedrock-1.26.70.mcaddon  # bản cho Bedrock 1.26.70 (typeIds tự fork)
└── build/typeids/                      # typeIds.js tự fork cho 26.60/26.70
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

### Build các bản Minecraft

Script API không nhận diện được phiên bản game, nên mỗi bản là một file riêng. Đóng gói từ source tạm (không làm thay đổi source gốc), thay `typeIds.js` bằng commit tương ứng từ Chest UI:

```bash
cd /path/to/Shopkeeper
git clone --depth 50 https://github.com/Herobrine643928/Chest-UI.git /tmp/Chest-UI

build_one() {
  ver="$1"; commit="$2"
  work="/tmp/shopkeeper-build-$ver"
  rm -rf "$work"; mkdir -p "$work"
  cp -r "Shopkeeper Behavior Pack" "Shopkeeper Resource Pack" "$work/"
  git -C /tmp/Chest-UI show "$commit:BP/scripts/extensions/typeIds.js" \
    > "$work/Shopkeeper Behavior Pack/scripts/extensions/typeIds.js"
  ( cd "$work" && zip -r -q "/tmp/shopkeeper-$ver.mcaddon" \
      "Shopkeeper Behavior Pack" "Shopkeeper Resource Pack" \
      -x "*.DS_Store" "*/node_modules/*" )
  mv "/tmp/shopkeeper-$ver.mcaddon" "Shopkeeper-Bedrock-$ver.mcaddon"
  unzip -t "Shopkeeper-Bedrock-$ver.mcaddon" | tail -1
}

build_one 1.26.40 115d95c

# 1.26.50: typeIds từ fork AdemonG1tHub
git clone --depth 50 https://github.com/AdemonG1tHub/Chest-UI.git /tmp/Chest-UI-2650
mkdir -p /tmp/shopkeeper-build-1.26.50
cp -r "Shopkeeper Behavior Pack" "Shopkeeper Resource Pack" /tmp/shopkeeper-build-1.26.50/
cp /tmp/Chest-UI-2650/BP/scripts/extensions/typeIds.js \
  "/tmp/shopkeeper-build-1.26.50/Shopkeeper Behavior Pack/scripts/extensions/typeIds.js"
( cd /tmp/shopkeeper-build-1.26.50 && zip -r -q "/tmp/shopkeeper-1.26.50.mcaddon" \
    "Shopkeeper Behavior Pack" "Shopkeeper Resource Pack" -x "*.DS_Store" "*/node_modules/*" )
mv /tmp/shopkeeper-1.26.50.mcaddon "Shopkeeper-Bedrock-1.26.50.mcaddon"

# 1.26.60 / 1.26.70: typeIds tự fork đã lưu trong repo
build_self() {
  ver="$1"
  work="/tmp/shopkeeper-build-$ver"
  rm -rf "$work"; mkdir -p "$work"
  cp -r "Shopkeeper Behavior Pack" "Shopkeeper Resource Pack" "$work/"
  cp "build/typeids/typeIds-$ver.js" \
    "$work/Shopkeeper Behavior Pack/scripts/extensions/typeIds.js"
  ( cd "$work" && zip -r -q "/tmp/shopkeeper-$ver.mcaddon" \
      "Shopkeeper Behavior Pack" "Shopkeeper Resource Pack" \
      -x "*.DS_Store" "*/node_modules/*" )
  mv "/tmp/shopkeeper-$ver.mcaddon" "Shopkeeper-Bedrock-$ver.mcaddon"
  unzip -t "Shopkeeper-Bedrock-$ver.mcaddon" | tail -1
}
build_self 1.26.60
build_self 1.26.70
```

> Lưu ý: `--depth 50` đủ để fetch 3 commit trên; nếu repo sâu hơn hãy dùng `git clone` thường. Với bản 26.60/26.70 không cần clone — typeIds đã có trong `build/typeids/`.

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
- Rebind entity theo tag khi `entityId` đổi sau restart: nếu vị trí entity tìm được lệch quá 3 block so với vị trí đã lưu, addon ghi cảnh báo để admin kiểm tra (vẫn rebind để không chặn recovery hợp lệ).
- Dọn orphan: entity storage bị mất tag **nhưng còn chứa item** được giữ lại và cảnh báo (tránh mất đồ do tag hỏng); chỉ entity rỗng mới bị xoá.

**Lấy item ra khỏi kho (giao dịch an toàn):** việc rút item qua **View Storage** dùng cơ chế *withdraw* đồng bộ, khoá theo `player|shop|slot`:

1. Từ chối ngay nếu kho không ở trạng thái `FOUND`, có nhiều entity cùng tag, hoặc container không đọc được — **không** đoán là kho rỗng.
2. Đọc item vào escrow → **xoá khỏi entity trước** → mới giao vào túi player → settle.
3. Giao đủ: item bị xoá khỏi kho. Giao một phần: phần dư trả về **đúng slot cũ**. Giao không được / túi đầy / deliver ném lỗi: **rollback toàn bộ** về slot cũ.
4. Bấm liên tục cùng 1 slot bị trả `BUSY` (chống double-submit). Nút Storage và callback rút item đều re-check tag `admin`; mọi thao tác liên quan tới asset còn đi qua operation lock.

Điều này đảm bảo không có tình trạng "item vừa ở túi vừa lại ở kho" (dupe) ngay cả khi bước ghi/xoá bị lỗi giữa chừng.

**Nếu bước settle/ghi phần dư thất bại:** addon **không** báo giao dịch thành công giả. Nó thử ghi lại qua `_writeSlot` (resolve lại, có thể spawn entity mới); nếu vẫn hỏng, vật phẩm được **drop tại chân player** để không bao giờ mất đồ, và trả trạng thái `ERROR` kèm thông báo cho player báo admin. Trường hợp giao một phần mà settle hỏng, phần đã vào túi vẫn giữ nguyên, phần dư đi theo cùng cơ chế dự phòng.

**Mailbox nhận thưởng:** trạng thái `claiming` là khoá giao dịch tạm, **không phải trạng thái cuối**. Mọi nhánh (túi đầy, thêm một phần, `addItem` ném lỗi, spawn thưởng thất bại) đều đưa entry về `ready` và lưu lại số lượng còn dư. Khi script reload/crash giữa chừng, `Mailbox.recoverClaiming()` chạy lúc world load: item còn trong rương → mở lại `ready`; rương rỗng → xoá index cũ. Nhờ vậy item thưởng không bị kẹt ở `claiming` (vốn bị `claim`/`adminRemove`/`dropAdminReward` từ chối).

**Khôi phục thủ công:** mở **Shop Manager → Storage diagnostics** (ô 53), chọn box cần xử lý. Addon chỉ thử lại khi player đứng gần vị trí đã lưu (bán kính ~160 block) và chunk đã load — không dùng ticking-area tự động cho mọi kho.

---

## Tests (regression)

Bộ test chạy bằng Node, dùng mock `@minecraft/server` qua ESM loader và **import trực tiếp source thật** trong Behavior Pack (không copy, không test double cũ):

```bash
node tests/run-all.mjs
```

Bao gồm:
- `mailbox-claiming.test.mjs` — 15 test: partial claim / túi đầy / addItem lỗi / spawn lỗi đều khôi phục `ready`; `recoverClaiming()` xử lý entry `claiming` sau reload.
- `storage-settle.test.mjs` — 9 test: baseline withdraw, rollback túi đầy, và các nhánh `settle()` thất bại (không báo `ok` giả, item không mất).
- `virtual-container-ui.beta.test.mjs` — 31 test: grid分页, click → restore + `enhancedTradeUi`, chặn rút item, nav trang, close/reopen, missing shop (dùng beta loader riêng).

---

## Beta: VirtualContainer UI (1.26.70 preview)

[`Shopkeeper-Beta-VirtualContainer-1.26.70.mcaddon`](virtual-container-beta/README.md) là bản **thử nghiệm** dùng Script API beta (`@minecraft/server 2.13.0-beta`) để hiển thị bảng trade bằng **VirtualContainer** — icon là ItemStack thật nên hết hẳn lỗi lệch icon.

```bash
node virtual-container-beta/build-beta.mjs   # build lại từ source stable, không sửa source
```

Nguyên tắc: **VirtualContainer chỉ là UI** (mất khi reload, không sinh close event) nên không lưu trạng thái kinh tế; Storage Entity vẫn là backend. Mở bảng: `/scriptevent shopkeeperbeta:vc <shop> [link]`. Xem chi tiết, giới hạn và cách bật Beta APIs tại [`virtual-container-beta/README.md`](virtual-container-beta/README.md).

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

> Phần giao diện Chest UI được mượn từ [Chest-UI](https://github.com/Herobrine643928/Chest-UI.git) theo giấy phép **CC BY 4.0** — yêu cầu ghi nhận tác giả. Xem [`CREDITS.md`](./CREDITS.md). Điều này không làm thay đổi quyền thương mại của phần mã Shopkeeper (MIT).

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
