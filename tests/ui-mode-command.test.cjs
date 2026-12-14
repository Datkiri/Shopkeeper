/**
 * `/e:ui <actionform|chest|status>` — lệnh admin đổi giao diện.
 *
 * Lệnh này thay hẳn `/scriptevent shopkeeper:ui` cũ. Test ở đây KHÔNG chỉ so
 * chuỗi trong source: nó cắt hàm `registerUiModeCommand()` ra, chạy với một
 * registry giả rồi bấm đúng callback mà Bedrock sẽ gọi. Nhờ vậy bắt được cả
 * lỗi "khai báo đúng nhưng tham số sai" và "đổi được mode nhưng quên broadcast".
 *
 * Chạy: node tests/ui-mode-command.test.cjs
 */
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const source = fs.readFileSync(path.join(root, "Shopkeeper Behavior Pack", "scripts", "main.js"), "utf8");

/** Cắt 1 function top-level (đóng bằng `}` ở cột 0). */
function fnSource(name) {
	const start = source.indexOf(`function ${name}(`);
	assert.ok(start >= 0, `${name} phải tồn tại trong main.js`);
	const end = source.indexOf("\n}", start) + 2;
	assert.ok(end > start, `${name} phải đóng bằng '}' ở cột 0`);
	return source.slice(start, end);
}

let pass = 0, fail = 0;
const failures = [];
function check(name, fn) {
	try { fn(); pass++; }
	catch (error) { fail++; failures.push(`${name}  ->  ${error.message}`); }
}

/**
 * Dựng môi trường giả: registry ghi lại lời đăng ký, mc tối thiểu, player thật
 * là instance của lớp Player giả để `instanceof mc.Player` đúng như runtime.
 */
function build({ enumThrows = false, deny = false } = {}) {
	const registered = { enums: [], commands: [] };
	const effects = { setUiMode: [], status: [], messages: [] };

	const registry = {
		registerEnum(name, values) {
			if (enumThrows) throw new Error("registry không hỗ trợ Enum");
			registered.enums.push({ name, values });
		},
		registerCommand(cmd, cb) { registered.commands.push({ cmd, cb }); }
	};

	const players = [];
	class Player {
		constructor(name, admin) { this.name = name; this.admin = admin; this.messages = []; }
		hasTag(tag) { return tag === "admin" && this.admin === true; }
		sendMessage(message) { this.messages.push(message); effects.messages.push({ who: this.name, message }); }
	}

	const world = { getAllPlayers: () => players.slice() };
	const mc = {
		Player,
		CommandPermissionLevel: { Admin: "Admin", Any: "Any" },
		CustomCommandParamType: { String: "String", Enum: "Enum" },
		world,
		system: { run: fn => fn() }
	};

	const setUiMode = (worldRef, mode, player) => {
		effects.setUiMode.push({ worldRef, mode, player });
		if (deny) return { ok: false, mode: "actionform", message: { rawtext: [{ text: "denied" }] } };
		return { ok: true, mode, message: { rawtext: [{ text: `set:${mode}` }] } };
	};
	const getUiModeStatus = (worldRef, player) => {
		effects.status.push({ worldRef, player });
		return { ok: true, mode: "actionform", message: { rawtext: [{ text: "status" }] } };
	};
	const isAdminNow = player => !!player && typeof player.hasTag === "function" && player.hasTag("admin") === true;

	const factory = new Function(
		"mc", "log", "setUiMode", "getUiModeStatus", "isAdminNow",
		`${fnSource("registerUiModeCommand")}\nreturn registerUiModeCommand;`
	);
	const registerUiModeCommand = factory(
		mc, { w() {}, err() {} }, setUiMode, getUiModeStatus, isAdminNow
	);

	return { registerUiModeCommand, registry, registered, effects, world, Player, players };
}

/* ------------------------------------------------------------------ */
/* 1. Hình dạng lệnh đăng ký                                          */
/* ------------------------------------------------------------------ */
check("đăng ký enum shopkeeper:ui_mode với đủ 3 giá trị", () => {
	const h = build();
	h.registerUiModeCommand(h.registry);
	assert.equal(h.registered.enums.length, 1);
	assert.deepEqual(h.registered.enums[0], {
		name: "shopkeeper:ui_mode",
		values: ["actionform", "chest", "status"]
	});
});

check("e:ui là lệnh Admin, không đòi cheats, tham số là enum", () => {
	const h = build();
	h.registerUiModeCommand(h.registry);
	assert.equal(h.registered.commands.length, 1, "phải đăng ký đúng 1 lệnh");
	const { cmd } = h.registered.commands[0];
	assert.equal(cmd.name, "e:ui");
	assert.equal(cmd.permissionLevel, "Admin", "đổi giao diện phải là quyền Admin");
	assert.equal(cmd.cheatsRequired, false, "op phải dùng được khi world tắt cheats");
	assert.equal(typeof cmd.description, "string");
	assert.deepEqual(cmd.mandatoryParameters, [
		{ name: "shopkeeper:ui_mode", type: "Enum" }
	]);
});

/* ------------------------------------------------------------------ */
/* 2. Hành vi khi chạy                                                */
/* ------------------------------------------------------------------ */
function run(h, player, args) {
	const { cb } = h.registered.commands[0];
	return cb(player === undefined ? {} : { sourceEntity: player }, args);
}

check("`/e:ui chest` gọi setUiMode(chest) và báo cho người gõ", () => {
	const h = build();
	h.registerUiModeCommand(h.registry);
	const alice = new h.Player("Alice", true);
	h.players.push(alice);
	run(h, alice, ["chest"]);
	assert.equal(h.effects.setUiMode.length, 1);
	assert.equal(h.effects.setUiMode[0].mode, "chest");
	assert.equal(h.effects.setUiMode[0].player, alice);
	assert.equal(h.effects.setUiMode[0].worldRef, h.world, "phải truyền mc.world");
	assert.equal(alice.messages.length, 1, "người gõ phải nhận thông báo kết quả");
});

check("`/e:ui status` chỉ đọc, không đổi mode", () => {
	const h = build();
	h.registerUiModeCommand(h.registry);
	const alice = new h.Player("Alice", true);
	h.players.push(alice);
	run(h, alice, ["status"]);
	assert.equal(h.effects.setUiMode.length, 0, "status không được ghi DP");
	assert.equal(h.effects.status.length, 1);
	assert.equal(alice.messages.length, 1);
});

check("giá trị được trim + lowercase trước khi dùng", () => {
	const h = build();
	h.registerUiModeCommand(h.registry);
	const alice = new h.Player("Alice", true);
	run(h, alice, ["  ACTIONFORM  "]);
	assert.equal(h.effects.setUiMode[0].mode, "actionform");
});

check("broadcast chỉ tới admin khác, không tới player thường", () => {
	const h = build();
	h.registerUiModeCommand(h.registry);
	const alice = new h.Player("Alice", true);
	const bob = new h.Player("Bob", true);
	const carol = new h.Player("Carol", false);
	h.players.push(alice, bob, carol);
	run(h, alice, ["actionform"]);
	assert.equal(alice.messages.length, 1, "Alice chỉ nhận thông báo kết quả, không tự broadcast");
	assert.equal(bob.messages.length, 1, "admin khác phải nhận broadcast");
	assert.equal(carol.messages.length, 0, "player thường không được nhận broadcast");
	const fragment = bob.messages[0].rawtext[1];
	assert.equal(fragment.translate, "shopkeeper.ui.mode.broadcast");
	assert.deepEqual(fragment.with, ["Alice", "actionform"]);
});

check("broadcast bị bỏ khi setUiMode từ chối (không phải admin tag)", () => {
	const h = build({ deny: true });
	h.registerUiModeCommand(h.registry);
	const alice = new h.Player("Alice", true);
	const bob = new h.Player("Bob", true);
	h.players.push(alice, bob);
	run(h, alice, ["chest"]);
	assert.equal(alice.messages.length, 1, "vẫn phải báo lỗi cho người gõ");
	assert.equal(bob.messages.length, 0, "không broadcast khi đổi thất bại");
});

check("nguồn không phải player thì bỏ qua", () => {
	const h = build();
	h.registerUiModeCommand(h.registry);
	run(h, undefined, ["chest"]);              // origin rỗng (block / server)
	run(h, { name: "Fake" }, ["chest"]);       // không phải instance mc.Player
	assert.equal(h.effects.setUiMode.length, 0);
	assert.equal(h.effects.status.length, 0);
});

/* ------------------------------------------------------------------ */
/* 3. Đường lùi khi registry không hỗ trợ Enum                        */
/* ------------------------------------------------------------------ */
check("registerEnum lỗi thì rơi về tham số String, vẫn đăng ký được lệnh", () => {
	const h = build({ enumThrows: true });
	h.registerUiModeCommand(h.registry);
	assert.equal(h.registered.enums.length, 0);
	assert.equal(h.registered.commands.length, 1, "lệnh vẫn phải được đăng ký");
	const { cmd } = h.registered.commands[0];
	assert.equal(cmd.name, "e:ui");
	assert.deepEqual(cmd.mandatoryParameters, [{ name: "mode", type: "String" }]);
});

check("đường lùi String vẫn chạy đúng khi bấm", () => {
	const h = build({ enumThrows: true });
	h.registerUiModeCommand(h.registry);
	const alice = new h.Player("Alice", true);
	run(h, alice, ["chest"]);
	assert.equal(h.effects.setUiMode[0].mode, "chest");
});

/* ------------------------------------------------------------------ */
/* 4. Scriptevent cũ đã bị gỡ                                          */
/* ------------------------------------------------------------------ */
check("không còn handler scriptevent shopkeeper:ui", () => {
	// Comment mô tả lịch sử thì được phép; chỉ cấm CODE so id với "shopkeeper:ui".
	assert.equal(/ev\.id\s*[!=]==\s*["']shopkeeper:ui["']/.test(source), false,
		"scriptevent shopkeeper:ui phải bị xoá hẳn, không để handler chết");
	const subscribeCount = (source.match(/scriptEventReceive\.subscribe/g) || []).length;
	assert.equal(subscribeCount, 3,
		"còn đúng 3 subscriber: custom_item_offset, spawn_trade_npc, namespace:*");
});

check("khối startup thực sự gọi registerUiModeCommand", () => {
	const startup = source.slice(source.indexOf("mc.system.beforeEvents?.startup?.subscribe"));
	const body = startup.slice(0, startup.indexOf("\n});") + 4);
	assert.ok(body.includes("registerUiModeCommand(init.customCommandRegistry)"),
		"lệnh phải được đăng ký trong startup, không phải afterEvents");
});

/* ------------------------------------------------------------------ */
console.log("");
if (failures.length) {
	for (const line of failures) console.error("  ✗ " + line);
	console.error(`\nui-mode-command: ${pass} passed, ${fail} failed\n`);
	process.exit(1);
}
console.log(`ui-mode-command: ${pass} passed, ${fail} failed (${pass + fail} assertions)`);
