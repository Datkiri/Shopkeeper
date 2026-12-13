/**
 * Unified UI mode — single source of truth for Chest UI vs ActionForm UI.
 *
 * Mode is persisted in Dynamic Property `shopkeeper:ui-mode`. All business
 * logic stays in origin/main; this module only reads/validates the preference.
 * Worlds without the DP default to ActionForm; worlds that already saved a
 * mode keep their saved choice. No event subscriptions here (they live in main.js).
 */

import { log } from "../logger.js";

export const UI_MODE_DP = "shopkeeper:ui-mode";
export const UI_MODE_CHEST = "chest";
export const UI_MODE_ACTIONFORM = "actionform";

const VALID_MODES = new Set([UI_MODE_CHEST, UI_MODE_ACTIONFORM]);

/** Localised result message (rawtext) for setUiMode(). */
function modeMessage(key, withValues = []) {
	const fragment = { translate: key };
	if (withValues && withValues.length) fragment.with = withValues.map(String);
	return { rawtext: [{ translate: "shopkeeper.prefix" }, fragment] };
}

/**
 * Read the active UI mode. Default for a fresh world is ActionForm; an
 * already-persisted valid mode is always honoured (upgrade-safe).
 * @param {object} worldRef mc.world
 * @returns {"chest"|"actionform"} always a valid mode
 */
export function getUiMode(worldRef) {
	try {
		const raw = worldRef?.getDynamicProperty?.(UI_MODE_DP);
		if (raw === UI_MODE_ACTIONFORM) return UI_MODE_ACTIONFORM;
		if (raw === UI_MODE_CHEST) return UI_MODE_CHEST;
		if (raw === undefined || raw === null) return UI_MODE_ACTIONFORM;
		// Unknown/corrupted value -> fall back and rewrite so the DP self-heals.
		try {
			worldRef?.setDynamicProperty?.(UI_MODE_DP, UI_MODE_ACTIONFORM);
		} catch (error) {
			log.w("ui", "uiMode: cannot rewrite invalid DP", { raw: String(raw) });
		}
		return UI_MODE_ACTIONFORM;
	} catch (error) {
		log.w("ui", "uiMode: DP read failed", {});
		return UI_MODE_ACTIONFORM;
	}
}

/**
 * Change UI mode. Admin only, case-insensitive value.
 * @param {object} worldRef mc.world
 * @param {string} mode "chest" | "actionform" (case-insensitive)
 * @param {object} player player issuing the change
 * @returns {{ok: boolean, mode: string, message: object}} message is localised rawtext
 */
export function setUiMode(worldRef, mode, player) {
	if (!player || typeof player.hasTag !== "function" || player.hasTag("admin") !== true) {
		return { ok: false, mode: getUiMode(worldRef), message: modeMessage("shopkeeper.ui.mode.denied") };
	}
	const normalized = typeof mode === "string" ? mode.trim().toLowerCase() : "";
	if (!VALID_MODES.has(normalized)) {
		return {
			ok: false,
			mode: getUiMode(worldRef),
			message: modeMessage("shopkeeper.ui.mode.invalid", [typeof mode === "string" ? mode : "?"])
		};
	}
	try {
		worldRef?.setDynamicProperty?.(UI_MODE_DP, normalized);
	} catch (error) {
		log.err("ui", error, { action: "setUiMode.write" });
		return { ok: false, mode: getUiMode(worldRef), message: modeMessage("shopkeeper.ui.mode.save.failed") };
	}
	log.open("setUiMode", { player: player.name, mode: normalized });
	return { ok: true, mode: normalized, message: modeMessage("shopkeeper.ui.mode.set", [normalized]) };
}

/**
 * @param {object} worldRef mc.world
 * @returns {boolean}
 */
export function isActionFormMode(worldRef) {
	return getUiMode(worldRef) === UI_MODE_ACTIONFORM;
}

/**
 * Status feedback — reports current mode without changing it (admin only).
 * @param {object} worldRef mc.world
 * @param {object} player
 * @returns {{ok: boolean, mode: string, message: object}}
 */
export function getUiModeStatus(worldRef, player) {
	if (!player || typeof player.hasTag !== "function" || player.hasTag("admin") !== true) {
		return { ok: false, mode: getUiMode(worldRef), message: modeMessage("shopkeeper.ui.mode.denied") };
	}
	return { ok: true, mode: getUiMode(worldRef), message: modeMessage("shopkeeper.ui.mode.status", [getUiMode(worldRef)]) };
}
