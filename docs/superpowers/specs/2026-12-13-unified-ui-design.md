# Shopkeeper MCPE — Unified UI (Chest UI + ActionForm) design

**Date**: 2026-12-13
**Status**: draft for builder-check → owner approval
**Owner decision already given**: admin switches between the two UIs via an in-game command.

> **Update (shipped):** the switch command is now the custom command `/e:ui <actionform|chest|status>`
> (`registerUiModeCommand` in `main.js`, `cheatsRequired: false`). Every `/scriptevent shopkeeper:ui …`
> reference below is the original draft and is kept only as history — the scriptevent handler was removed.

---

## 1. Intent & why

The repository currently ships **two mutually exclusive addon editions**:

- `Shopkeeper Behavior Pack` + `Shopkeeper Resource Pack` — the **Chest UI** edition (custom `ChestFormData` rendered through `ui/chest_*.json` + `beacon.item_renderer`), with Folder Set UI, inventory-select forms and `UI: /scriptevent namespace:<name> <link>` lines in tool lore.
- `Shopkeeper ActionForm Behavior Pack` + `Shopkeeper ActionForm Resource Pack` — the **ActionForm** edition (vanilla `@minecraft/server-ui` `ActionFormData`/`ModalFormData` only), Folder Set UI removed, item pick via `beforeEvents.itemUse` (hold item + right-click).

The ActionForm edition has **never been committed to git** — it exists only as untracked files in the main working tree. Meanwhile `origin/main` (v1.3.1, commit `a15f5b0`) has moved on: 16 commits added security fixes, modularised scripts into `scripts/extensions/*`, a `build/` pipeline emitting seven per-version `.mcaddon` files, and full docs.

Goal: **one addon** that contains both UI implementations; an admin runs a single command in-game to select which UI is active, and the choice persists in a Dynamic Property.

## 2. Goals / non-goals / anti-goals

**Goals**
- One BP + one RP pair (one `.mcaddon` per Bedrock version from the existing `build/` pipeline).
- `/scriptevent shopkeeper:ui <actionform|chest|status>` — admin only, case-insensitive value, persists in DP.
- Default = `actionform` for worlds that never persisted `shopkeeper:ui-mode`; worlds with a saved valid mode keep their saved choice.
- All business logic, DP schema, security fixes and per-version typeIds from `origin/main` stay **byte-identical in behaviour**. Only the presentation layer forks.

**Non-goals**
- No runtime Bedrock-version selection. Keep the seven per-version typeIds builds as-is (the user explicitly chose UI-mode switching only; Script API cannot read numeric game version at runtime).
- No re-implementation of trade DP / storage / shulker / policy / security code from `origin/main`.
- Do not touch the dirty main working tree (599 modified/deleted files, untracked ActionForm packs). All work happens in the worktree `.claude/worktrees/merge-ui` on branch `feat/unified-ui`.
- Do not resurrect the removed third-party `balo` feature.

**Anti-goals**
- Shipping two separate `.mcaddon` files and calling that "one addon".
- Fixing unrelated bugs found during the port in the same change. Log them instead.

## 3. Constraints & decisions already made

| Item | Decision | Reason |
|---|---|---|
| Base branch | `origin/main` @ `a15f5b0` | Has all 16 newer commits; local `5ec06ac` is stale and missing security fixes. |
| ActionForm source | Untracked `Shopkeeper ActionForm Behavior Pack/scripts/main.js` (~5026 lines) in the main working tree | Only copy in existence; never committed. Read-only source for the port. |
| Merge mechanism | Port ActionForm renderers into new module(s), branch at UI call sites in `main.js` | A git merge is impossible — the editions were never branches of each other in git. |
| Mode storage | Dynamic Property `shopkeeper:ui-mode`, values `"chest"` / `"actionform"` | Persists across world reloads; readable by all modules; no new dependency. |
| Admin check | `player.hasTag("admin")` at execution time, same as `origin/main`'s other admin gates | Consistent with existing security model (P0 audit commit `c7c4c55`). |
| Command namespace | `shopkeeper:ui` | Existing commands use `ecraft:` (custom-item offset) and `shopkeeper:balo_info`; `shopkeeper:` matches the addon identity. |
| Manifest UUIDs | Keep `origin/main` UUIDs; bump BP `1.3.1 → 1.4.0`, RP `1.5.1 → 1.6.0` | New feature = minor bump. ActionForm's old UUIDs are discarded (single addon). |
| RP contents | One RP containing **both** sets: existing `ui/chest_*.json`, `server_form.json`, `furnace_server_form.json` plus the ActionForm RP's `texts/`, `models/`, `textures/` if they add keys/visuals not already present | ActionForm mode uses vanilla forms and needs no custom UI JSON, but its language keys/entity textures must be present. Dedupe by exact filename+hash before copying. |
| Build outputs | Regenerate all seven `Shopkeeper-Bedrock-1.26.{20,30,40,50,60,70}.mcaddon` + default `Shopkeeper Behavior Pack.mcaddon` | Keeps strict sync with upstream shipping contract. |
| Tests | Extend `tools/form-preview` simulator tests (source-truth VM) + existing `tests/` node suites; add a mode-switch case for each UI entry point | Bot cannot dispatch `beforeEvents.itemUse` (already established), so simulator is the verification path for the ActionForm pick flow. |

## 4. Architecture

### 4.1 New modules (under `Shopkeeper Behavior Pack/scripts/extensions/`)

- **`uiMode.js`** — single source of truth:
  - `getUiMode(world)` → `"chest" | "actionform"` (DP `shopkeeper:ui-mode`, default `"actionform"` for worlds without the DP, unknown values fall back to `"actionform"` and are rewritten).
  - `setUiMode(world, mode, player)` → validates `player.hasTag("admin")`, writes DP, returns a localised result.
  - `isActionFormMode(world)` convenience wrapper.
  - No event subscriptions here (kept in `main.js` alongside the other scriptevents).

- **`actionformUi.js`** — ported ActionForm presentation layer. Contains the ActionForm equivalents of the Chest UI screens, extracted verbatim from the untracked ActionForm `main.js` wherever practical, then adapted to import shared helpers from `origin/main` modules instead of redefining them:
  - shop root / folder browsing (ActionForm buttons instead of `ChestFormData` 54-slot pages)
  - trade detail + craft (once / multiple)
  - ingredient pick (hold-item + right-click via `beforeEvents.itemUse`, restricted-execution-safe: clone in event, commit in `system.run()`)
  - daily order board, policy admin, settings — only where the two editions actually differ
  - **No** Folder Set UI (ActionForm edition deliberately removed it; in ActionForm mode folder-set nodes render as ordinary folders).

  Each exported function takes the same arguments as its Chest UI counterpart so `main.js` can branch with a one-line guard.

### 4.2 `main.js` changes (surgical, not a rewrite)

For every UI entry point that currently constructs `ChestFormData`, add:

```js
if (isActionFormMode(mc.world)) return openActionFormXxx(/* same args */);
```

Identified Chest UI call sites in `origin/main:main.js`: lines **1768, 2194, 2643, 3417, 4194, 4723, 4843, 4952** (8 sites). Each needs an ActionForm counterpart. Non-chest forms (`ActionFormData`/`ModalFormData`) are already shared and need no branch.

Additional branches:
- `beforeEvents.itemUse` (line ~1917): in ActionForm mode, treat a held item as an ingredient-pick confirmation; in Chest UI mode keep current behaviour. Keep the existing restricted-execution pattern.
- Tool lore lines `UI: /scriptevent namespace:...` (lines ~2700, ~2778): omit in ActionForm mode (the old ActionForm edition already removed them).
- `scriptevent` handler (line ~4862): add `shopkeeper:ui` case with admin gate; keep `ecraft:custom_item_offset` unchanged.
- `world.afterEvents.playerSpawn` (line ~4985): on join, send a one-time chat notice of the active mode to admins only (localised key, no title/actionbar).

### 4.3 Resource pack

- Copy ActionForm RP `texts/*.lang` entries **only for keys missing** in the Chest UI RP (merge by key, never overwrite existing translations).
- Copy any ActionForm-only entity/item textures and models; skip files with identical hash.
- Keep every `ui/*.json` from `origin/main` (Chest UI mode still needs them).
- RP manifest version bump `1.5.1 → 1.6.0`, dependency on BP `1.3.1 → 1.4.0`.

### 4.4 Build & docs

- Update `build/` scripts if they copy/pack script files explicitly, so the two new modules are included.
- README: add a "Chuyển giao diện" section with the exact command, default, persistence and admin requirement; add the mode table to the feature list. Do not rewrite unrelated README sections.
- CREDITS: unchanged (Chest UI credit already present).

## 5. Verification plan

1. `node --check` on every `.js` in both packs (source-truth, no bundler).
2. Existing test suites (`npm test` / `tests/*.js`) must stay green with the new source.
3. Simulator (`tools/form-preview`, source-truth VM) scenarios:
   - default mode = actionform (no saved DP): open shop → ActionForm screen renders.
   - `/scriptevent shopkeeper:ui actionform` by admin → DP written → reopen shop → ActionForm screen renders.
   - same command by non-admin → rejected, DP unchanged.
   - `status` → reports current mode without changing it.
   - reload simulation (world state re-read) → mode persists.
   - ActionForm ingredient pick → itemUse path → trade created; verify no double-execution.
   - Folder Set node in ActionForm mode → renders as ordinary folder, no crash.
4. Build seven `.mcaddon` files; verify each zip contains the two new modules in `scripts/extensions/`.
5. Evidence log kept under `deliverables/gstack/` (report file, see §7).

## 6. Risks & mitigations

| Risk | Mitigation |
|---|---|
| Port drift: ActionForm source is 70 hunks / ~1200 lines different from the stale Chest UI copy, not from `origin/main` | Port by **behaviour** (screen-by-screen), not by blind patch. Verify each screen against both sources. |
| Duplicate event subscriptions if two modules both register | Only `main.js` subscribes to events; `actionformUi.js` exports plain functions. |
| Restricted-execution on `beforeEvents.itemUse` | Clone item in the event; defer all DP/world writes to `mc.system.run()` — same pattern already proven in the ActionForm source. |
| Language key collisions during `.lang` merge | Merge by key; existing key wins; log any collisions in the report. |
| Dirty main working tree accidentally modified | All edits confined to the worktree; final report lists every changed path with hash. |

## 7. Deliverables

- Branch `feat/unified-ui` in the repo worktree with committed changes (one feature commit, conventional message).
- Seven rebuilt `.mcaddon` files.
- Report at `deliverables/gstack/feature-dev-unified-ui-2026-12-13.md` following the GStack lead format (TL;DR, conclusion card, member findings, findings table, action list, limitations, index, disclaimer).

## 8. Builder-check decisions (lead's calls)

Three questions were raised by an independent builder-check and resolved here:

1. **Toolchain is untracked and absent from `origin/main`.** `tests/`, `tools/form-preview` and `package.json` exist only in the dirty main tree and target the old monolithic `main.js`. Decision: **do not commit them into the feature branch** (upstream deliberately stopped tracking them). Verification runs against a scratch copy: copy the new source + the untracked simulator into a temp dir, adapt only what is needed to load the modular source, and record honestly which checks were actually executed. `node --check` against the real new files is always run in place.
2. **Which side wins where presentation and business logic are mixed.** Decision: **`origin/main` is the sole authority for business logic, DP schema and security.** The untracked ActionForm source is used strictly as a *presentation specification* — which screens exist, which buttons/labels they show, and what the user flow is. No handler that writes DP, creates a trade, moves items or touches storage may be copied verbatim; each is re-implemented on top of `origin/main` helpers (`tradeStore`, `Storage`, `policyStore`, `fsetCore`, `shopFeatures`). This is slower but prevents re-importing the 16 fixed defects.
3. **Admin access when cheats are disabled.** `scriptevent` already requires cheats for the existing `ecraft:custom_item_offset` command, so the same convention is acceptable for `shopkeeper:ui`. Additionally, add a **"Giao diện" entry in the existing admin Settings form** (`main.js` ~line 3536, `shopkeeper.settings.title`) that calls the same `setUiMode()` — a no-cheat path for worlds with cheats off. Both paths enforce `hasTag("admin")`.

## 9. Explicitly left to builder

- Exact localisation key names for the new command feedback (`shopkeeper.ui.mode.*`) — follow the existing `shopkeeper.*` naming convention.
- Show the mode notice to admins on mode change and on join (builder's call, recorded in the report).
- File name `actionformUi.js` may be split if it exceeds ~600 lines; keep it under `scripts/extensions/`.
