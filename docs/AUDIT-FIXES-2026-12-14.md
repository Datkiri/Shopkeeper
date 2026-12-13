# Audit fixes — 2026-12-14

Phản hồi từ bản đánh giá tĩnh commit `a15f5b0a` / release `v1.3.1`. Đã **verify lại bằng code thật** trước khi sửa; chỉ áp dụng các phát hiện có thật.

## P0 — đã sửa

### 1. Mailbox: entry kẹt ở `claiming`
- **Xác nhận:** `deliverToInventory()` ghi `state = "claiming"` rồi ở nhánh partial ghi đè preview nhưng **không đưa state về `ready`**; nhánh `catch` cũng vậy. `claim()`, `adminRemove()`, `dropAdminReward()` đều từ chối entry không ở `ready` ⇒ phần thưởng bị kẹt.
- **Sửa:**
  - `settleState()` — mọi exit path (partial / full / addItem throw / catch) đều đưa `claiming` về trạng thái ổn định; partial lưu cả `preview.amount` còn dư.
  - `dropAdminReward()` — khôi phục state nếu `spawnItem` ném lỗi.
  - `Mailbox.recoverClaiming()` — chạy lúc world load, đối chiếu slot rương vật lý: còn item → mở lại `ready`; rỗng → xoá index cũ. Xử lý trường hợp reload/crash giữa chừng.
- **Test:** `tests/mailbox-claiming.test.mjs` (15 assert).

### 2. Storage.withdraw(): bỏ qua kết quả `settle()`
- **Xác nhận:** `settle()` trả `false` khi không ghi lại được phần dư vào entity, nhưng 3 nhánh gọi đều bỏ qua kết quả → có thể báo `ok: true`/`FULL` trong khi item mất.
- **Sửa:**
  - Kiểm tra `settle()`; khi lỗi, `recoverRemainder()` thử `_writeSlot` (resolve lại) rồi drop tại chân player — không mất đồ.
  - Trả `status: "ERROR"` thay vì `ok` giả; `main.js` hiển thị thông báo + log cho admin.
- **Test:** `tests/storage-settle.test.mjs` (9 assert). Bộ withdraw cũ (18 assert) vẫn pass.

## P2 — đã xử lý
- Đưa test tự động vào repo: `node tests/run-all.mjs` (ESM loader, import source thật, không test double cũ).
- Bỏ track `node_modules/` (572 file) khỏi git — vốn đã nằm trong `.gitignore` nhưng bị force-add.
- Làm rõ `min_engine_version = 1.26.32`: số trong tên file chỉ là bảng typeIds, không phải engine tối thiểu.
- Build lại toàn bộ 7 `.mcaddon`; hash typeIds mỗi bản khớp 100% bản phát hành trước.

## Chưa làm (cần BDS thật / ngoài phạm vi tĩnh)
- P1: unload/reload chunk, giao dịch đồng thời, inventory đầy, Shulker lồng nhau, item component đặc biệt — phải chạy trên Bedrock Dedicated Server.
- Tách backend storage khỏi Chest UI, hỗ trợ nhiều cụm server (cần DB/API tập trung) — thay đổi kiến trúc lớn.
