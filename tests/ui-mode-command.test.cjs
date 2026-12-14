/**
 * `/e:ui <actionform|chest|status>` — lệnh admin đổi giao diện.
 *
 * Lệnh này thay hẳn `/scriptevent shopkeeper:ui` cũ. Test KHÔNG chỉ so chuỗi:
 * nó cắt nguyên khối `system.beforeEvents.startup.subscribe(...)` ra khỏi
 * main.js, chạy với một `customCommandRegistry` giả rồi bấm đúng callback mà
 * Bedrock sẽ gọi. Nhờ vậy bắt được cả lỗi "quên đăng ký enum", "đăng ký enum
 * sau lệnh dùng nó", "tham số khai báo sai" và "đổi được mode nhưng quên broadcast".
 *
 * Chạy: node tests/ui-mode-command.test.cjs
 */
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const source = fs.readFileSync(path.join(root, "Shopkeeper Behavior Pack", "scripts", "main.js"), "utf8");

const ANCHOR = "mc.system.beforeEvents?.startup?.subscribe(init => {";
const start = source.indexOf(ANCHOR);
assert.ok(start >= 0, "khối startup phải tồn tại trong main.js");
const end = source.indexOf("\n});", start) + 4;
const startupBlock = source.slice(start, end);
assert.ok(startupBlock.endsWith("});"), "khối startup phải đóng bằng '});' ở cột 0");

let pass = 0, fail = 0;
const failures = [];
function check(name, fn) {
	try { fn(); pass++; }
	catch (error) { fail++; failures.push(`${name}  ->  ${error.message}`); }
}

/** Chạy khối startup thật với một registry giả; trả về mọi thứ đã đăng ký. */
function boot(overrides = {}) {
	const order = [];
	const enums = [];
	const commands = [];
	const effects = { setUiMode: [], status: [], messages: [] };
	const players = [];

	const registry = {
		registerEnum(name, values) {
			order.push(`enum:${name}`);
			enums.push({ name, values });
		},
		registerCommand(cmd, cb) {
			order.push(`command:${cmd.name}`);
			commands.push({ cmd, cb });
		}
	};

	class Player {
		constructor(name, admin) { this.name = name; this.admin = admin; this.messages = []; }
		hasTag(tag) { return tag === "admin" && this.admin === true; }
		sendMessage(message) { this.messages.push(message); effects.messages.push({ who: this.name, message }); }
	}

	let startupCb = null;
	const mc = {
		Player,
		CommandPermissionLevel: { Admin: "Admin", Any: "Any" },
		CustomCommandParamType: { String: "String", Enum: "Enum" },
		world: { getAllPlayers: () => players.slice() },
		system: {
			beforeEvents: { startup: { subscribe: cb => { startupCb = cb; } } },
			run: fn => fn()
		}
	};

	const setUiMode = overrides.setUiMode || ((worldRef, mode, player) => {
		effects.setUiMode.push({ worldRef, mode, player });
		return { ok: true, mode, message: { rawtext: [{ text: `set:${mode}` }] } };
	});
	const getUiModeStatus = overrides.getUiModeStatus || ((worldRef, player) => {
		effects.status.push({ worldRef, player });
		return { ok: true, mode: "actionform", message: { rawtext: [{ text: "status" }] } };
	});
	const isAdminNow = player => !!player && typeof player.hasTag === "function" && player.hasTag("admin") === true;

	// Khối startup chỉ ĐĂNG KÝ; các hàm nghiệp vụ bên trong callback không chạy
	// nên chỉ cần khai báo cho đủ tên.
	new Function(
		"mc", "log", "setUiMode", "getUiModeStatus", "isAdminNow",
		"loadTradeRoot", "saveTradeRoot", "folderUi", "shopManagerUi", "migrateEntitiesCommand",
		startupBlock
	)(
		mc, { w() {}, err() {} }, setUiMode, getUiModeStatus, isAdminNow,
		() => null, () => true, () => {}, () => {}, () => {}
	);

	assert.ok(startupCb, "startup subscriber phải được đăng ký");
	startupCb({ customCommandRegistry: registry });

	return { order, enums, commands, effects, mc, Player, players, registry };
}

const uiCommand = h => h.commands.find(entry => entry.cmd.name === "e:ui");
function run(h, player, arg) {
	return uiCommand(h).cb(player === undefined ? {} : { sourceEntity: player }, arg);
}

/* ------------------------------------------------------------------ */
/* 1. Đăng ký enum + lệnh                                             */
/* ------------------------------------------------------------------ */
check("có đăng ký enum e:ui_mode với đủ 3 giá trị", () => {
	const h = boot();
	assert.equal(h.enums.length, 1, "phải đăng ký đúng 1 enum");
	assert.deepEqual(h.enums[0], {
		name: "e:ui_mode",
		values: ["actionform", "chest", "status"]
	});
});

check("enum được đăng ký TRƯỚC lệnh dùng nó", () => {
	const h = boot();
	const enumAt = h.order.indexOf("enum:e:ui_mode");
	const commandAt = h.order.indexOf("command:e:ui");
	assert.ok(enumAt >= 0, "thiếu registerEnum('e:ui_mode')");
	assert.ok(commandAt >= 0, "thiếu registerCommand('e:ui')");
	assert.ok(enumAt < commandAt,
		`registerEnum phải chạy trước registerCommand (enum@${enumAt}, command@${commandAt})`);
});

check("e:ui là lệnh Admin, không đòi cheats, tham số trỏ đúng enum", () => {
	const h = boot();
	const entry = uiCommand(h);
	assert.ok(entry, "phải đăng ký lệnh e:ui");
	assert.equal(entry.cmd.permissionLevel, "Admin", "đổi giao diện phải là quyền Admin");
	assert.equal(entry.cmd.cheatsRequired, false, "op phải dùng được khi world tắt cheats");
	assert.equal(typeof entry.cmd.description, "string");
	assert.deepEqual(entry.cmd.mandatoryParameters, [
		{ name: "e:ui_mode", type: "Enum" }
	], "tên tham số phải trùng tên enum đã đăng ký");
});

check("tên enum và tên tham số cùng namespace với lệnh e:", () => {
	const h = boot();
	const enumName = h.enums[0].name;
	const paramName = uiCommand(h).cmd.mandatoryParameters[0].name;
	assert.equal(enumName, paramName, "tham số phải tham chiếu đúng enum đã đăng ký");
	assert.ok(enumName.startsWith("e:"), "enum phải cùng namespace với lệnh");
});

/* ------------------------------------------------------------------ */
/* 2. Hành vi khi chạy                                                */
/* ------------------------------------------------------------------ */
check("`/e:ui chest` gọi setUiMode(chest) và báo cho người gõ", () => {
	const h = boot();
	const alice = new h.Player("Alice", true);
	h.players.push(alice);
	run(h, alice, "chest");
	assert.equal(h.effects.setUiMode.length, 1);
	assert.equal(h.effects.setUiMode[0].mode, "chest");
	assert.equal(h.effects.setUiMode[0].player, alice);
	assert.equal(h.effects.setUiMode[0].worldRef, h.mc.world, "phải truyền mc.world");
	assert.equal(alice.messages.length, 1, "người gõ phải nhận thông báo kết quả");
});

check("`/e:ui status` chỉ đọc, không đổi mode", () => {
	const h = boot();
	const alice = new h.Player("Alice", true);
	h.players.push(alice);
	run(h, alice, "status");
	assert.equal(h.effects.setUiMode.length, 0, "status không được ghi DP");
	assert.equal(h.effects.status.length, 1);
	assert.equal(alice.messages.length, 1);
});

check("giá trị được trim + lowercase trước khi dùng", () => {
	const h = boot();
	const alice = new h.Player("Alice", true);
	run(h, alice, "  ACTIONFORM  ");
	assert.equal(h.effects.setUiMode[0].mode, "actionform");
});

check("chấp nhận cả dạng mảng (tài liệu type là any[])", () => {
	const h = boot();
	const alice = new h.Player("Alice", true);
	run(h, alice, ["chest"]);
	assert.equal(h.effects.setUiMode[0].mode, "chest");
});

check("broadcast chỉ tới admin khác, không tới player thường", () => {
	const h = boot();
	const alice = new h.Player("Alice", true);
	const bob = new h.Player("Bob", true);
	const carol = new h.Player("Carol", false);
	h.players.push(alice, bob, carol);
	run(h, alice, "actionform");
	assert.equal(alice.messages.length, 1, "Alice chỉ nhận kết quả, không tự broadcast");
	assert.equal(bob.messages.length, 1, "admin khác phải nhận broadcast");
	assert.equal(carol.messages.length, 0, "player thường không được nhận broadcast");
	const fragment = bob.messages[0].rawtext[1];
	assert.equal(fragment.translate, "shopkeeper.ui.mode.broadcast");
	assert.deepEqual(fragment.with, ["Alice", "actionform"]);
});

check("không broadcast khi setUiMode từ chối (thiếu tag admin)", () => {
	const denied = { ok: false, mode: "actionform", message: { rawtext: [{ text: "denied" }] } };
	const h = boot({ setUiMode: () => denied, getUiModeStatus: () => denied });
	const alice = new h.Player("Alice", false);
	const bob = new h.Player("Bob", true);
	h.players.push(alice, bob);
	run(h, alice, "chest");
	assert.equal(alice.messages.length, 1, "vẫn phải báo lỗi cho người gõ");
	assert.equal(bob.messages.length, 0, "không broadcast khi đổi thất bại");
});

check("nguồn không phải player thì bỏ qua", () => {
	const h = boot();
	run(h, undefined, "chest");            // origin rỗng (block / server console)
	run(h, { name: "Fake" }, "chest");     // không phải instance mc.Player
	assert.equal(h.effects.setUiMode.length, 0);
	assert.equal(h.effects.status.length, 0);
});

/* ------------------------------------------------------------------ */
/* 3. Scriptevent cũ đã bị gỡ                                          */
/* ------------------------------------------------------------------ */
check("không còn handler scriptevent shopkeeper:ui", () => {
	// Comment mô tả lịch sử thì được phép; chỉ cấm CODE so id với "shopkeeper:ui".
	assert.equal(/ev\.id\s*[!=]==\s*["']shopkeeper:ui["']/.test(source), false,
		"scriptevent shopkeeper:ui phải bị xoá hẳn, không để handler chết");
	const subscribeCount = (source.match(/scriptEventReceive\.subscribe/g) || []).length;
	assert.equal(subscribeCount, 3,
		"còn đúng 3 subscriber: custom_item_offset, spawn_trade_npc, namespace:*");
});

/* ------------------------------------------------------------------ */
console.log("");
if (failures.length) {
	for (const line of failures) console.error("  ✗ " + line);
	console.error(`\nui-mode-command: ${pass} passed, ${fail} failed\n`);
	process.exit(1);
}
console.log(`ui-mode-command: ${pass} passed, ${fail} failed (${pass + fail} assertions)`);
