# Position-Marked Grid System — Design Spec

## Problem

`ChestFormData.show()` tạo **tất cả** N buttons (bao gồm empty slots) rồi dispatch tuần tự qua `ActionFormData`. Ví dụ: 54-slot chest với 5 items → tạo 54 buttons, 49 trong số đó là empty ( vô dụng).

**Constraint:** `ActionFormData` API bắt buộc thêm buttons theo thứ tự, không thể skip slot.

## Goal

- Script chỉ gửi buttons có nội dung (non-empty)
- Mỗi button gắn vị trí target trong grid
- JSON UI build sẵn empty slot templates, chỉ binding để show/hide
- Giảm số button dispatch từ O(N) xuống O(K) where K = non-empty slots

## Architecture

### Current Flow
```
Script                          JSON UI
──────                          ───────
buttonArray[0..53]    →    form.button() × 54    →    grid renders 54 items
                          (including 49 empty)
```

### New Flow
```
Script                          JSON UI
──────                          ───────
buttonMap: {3: btn, 7: btn}  →  form.button() × K  →  54 pre-built templates
                  ↑                                        ↓
          encode position                         each template binds to
          in button name                          collection_index + checks
                                                  position match
```

## Design

### 1. Script Side — Position-Encoded Buttons

**Button Name Protocol:**
```
pos#NNstack#NNdur#NN§rItem Name
│    │  │      │
│    │  │      └── Display name
│    │  └── Durability (00-99)
│    └── Stack size (01-99)
└── Target grid position (00-80)
```

**ChestFormData Changes:**
```javascript
class ChestFormData {
    #buttonMap;  // Map<slot, [rawtext, texture]>
    #titleText;
    #slotCount;

    constructor(size = 'small') {
        const sizing = CHEST_UI_SIZES.get(size);
        this.#titleText = { rawtext: [{ text: sizing[0] }] };
        this.#buttonMap = new Map();  // Only non-empty slots
        this.#slotCount = sizing[1];
    }

    button(slot, itemName, itemDesc, texture, stackSize, durability, enchanted) {
        // Encode position into button name
        const posPrefix = `pos#${String(slot).padStart(2, '0')}`;
        const stackPrefix = `stack#${String(stackSize).padStart(2, '0')}`;
        const durPrefix = `dur#${String(durability).padStart(2, '0')}`;
        const prefix = `${posPrefix}${stackPrefix}${durPrefix}§r`;

        // Build rawtext with position prefix
        // ... (existing logic)

        // Store in map (only non-empty slots)
        this.#buttonMap.set(slot, [buttonRawtext, textureId]);
        return this;
    }

    show(player) {
        const form = new ActionFormData().title(this.#titleText);

        // Only dispatch non-empty buttons
        for (const [slot, [rawtext, texture]] of this.#buttonMap) {
            form.button(rawtext, texture?.toString());
        }

        // Add inventory buttons (if enabled)
        // ...

        return form.show(player).then(response => {
            // Map selection back to slot
            if (!response.canceled) {
                const buttonSlots = [...this.#buttonMap.keys()];
                response.selectedSlot = buttonSlots[response.selection] ?? null;
            }
            return response;
        });
    }
}
```

### 2. JSON UI Side — Pre-built Templates

**chest_server_form.json Changes:**

```json
{
  "namespace": "chest_ui",

  "grid_items": {
    "type": "grid",
    "size": ["100%", "default"],
    "grid_dimensions": "$grid_size",
    "grid_item_template": "chest_ui.inventory_item_panel",
    "collection_name": "form_buttons",
    "layer": 1
  },

  "inventory_item_panel": {
    "type": "panel",
    "size": [18, 18],
    "layer": 1,
    "controls": [
      { "bg@chest_ui.cell": {} },
      { "inventory_button_amount@chest_ui.inventory_button_amount": {} },
      { "inventory_item@chest_ui.inventory_item": {} }
    ]
  },

  "inventory_item@chest_ui_inventory_system.button": {
    "$pressed_button_name": "button.form_button_click",
    "bindings": [
      {
        "binding_name": "#form_button_text",
        "binding_type": "collection",
        "binding_collection_name": "form_buttons"
      },
      {
        "binding_type": "collection_details",
        "binding_collection_name": "form_buttons"
      },
      {
        "binding_name": "#null",
        "binding_type": "view",
        "source_property_name": "(not (#form_button_text = ''))",
        "target_property_name": "#visible"
      }
    ],
    "default_control": "default",
    "hover_control": "hover",
    "pressed_control": "pressed",
    "controls": [
      { "default@chest_ui.default_control": {} },
      { "hover@chest_ui.hover_control": {} },
      { "pressed@chest_ui.pressed_control": {} }
    ]
  }
}
```

### 3. Position Matching Logic

**Option A: Title-Encoded Position Map (Recommended)**

Script encodes position map into title:
```
§c§h§e§s§t§5§4§r03,07,15,28,41
                ↑
                Comma-separated positions
```

JSON UI parses title to determine which positions have content:
```json
{
  "bindings": [
    {
      "binding_name": "#title_text",
      "binding_type": "global"
    },
    {
      "binding_type": "view",
      "source_property_name": "(not ((#title_text - '03') = #title_text))",
      "target_property_name": "#visible"
    }
  ]
}
```

**Problem:** JSON UI can't dynamically check if position N is in the list.

**Option B: Collection-Based Position Binding (Simpler)**

Script adds buttons sequentially (non-empty only), JSON UI uses `collection_index`:

```json
{
  "grid_items": {
    "type": "grid",
    "grid_dimensions": "$grid_size",
    "grid_item_template": "chest_ui.inventory_item_panel",
    "collection_name": "form_buttons"
  }
}
```

Grid maps collection items → positions sequentially. If script adds 5 buttons, they appear at positions 0-4.

**Problem:** Positions are wrong. Button for slot 41 appears at position 4.

**Option C: Hybrid — Script Dispatches All, JSON UI Hides Empty (Current + Optimized)**

Keep current approach but optimize:
1. Script still creates all N buttons
2. Empty buttons are lightweight (just `form.button('', undefined)`)
3. JSON UI hides empty via `#form_button_text = ''`
4. Optimize by reducing string operations for empty slots

**This is the safest approach — no breaking changes.**

### 4. Recommendation

**Option C (Hybrid)** is recommended because:

| Factor | Option A | Option B | Option C |
|--------|----------|----------|----------|
| Breaking changes | Yes | Yes | No |
| Complexity | High | Medium | Low |
| Position accuracy | Manual | Sequential only | Correct |
| Performance gain | Minimal | Minimal | Minimal |
| Risk | High | Medium | Low |

**Reason:** The bottleneck is not button count — it's engine API calls (`getComponent`, `getEnchantments`). Reducing 54→5 buttons saves ~50 string operations (negligible). Real performance gain comes from reducing inventory display or caching API calls.

## Alternative: If You Still Want Position Encoding

If you want to proceed with position encoding despite the trade-offs:

### Protocol v2: Encoded Slot Map in Title

```
Title: §c§h§e§s§t§5§4§r
       └── chest prefix └── slot count

Slot map (binary string): 000100010000000100000000000100000000000100000000000
                          0  1  2  3  4  5  6  7  ...                     53
                                     ↑        ↑              ↑             ↑
                                    1=has     1=has          1=has         1=has
                                    content   content        content       content
```

### JSON UI Parser

For each grid position N, check if slot map[N] = '1':

```json
{
  "bindings": [
    {
      "binding_name": "#title_text",
      "binding_name_override": "#raw_title"
    },
    {
      "binding_type": "view",
      "source_property_name": "(('%.1s' * (#raw_title - ('§c§h§e§s§t§5§4§r' * 1))) = '1')",
      "target_property_name": "#visible"
    }
  ]
}
```

**Problem:** JSON UI can't do `string[position]` indexing. String manipulation is limited to `substring`, `indexOf`, `*` (repeat), `-` (remove).

### Protocol v3: Position-Encoded Button Names

Script adds buttons with position prefix:
```
Button 0: pos#03stack#01dur#00§rDiamond Sword
Button 1: pos#07stack#01dur#00§rIron Pickaxe
```

JSON UI has 54 templates, each checking if its position matches:

```json
{
  "template_at_pos_3": {
    "bindings": [
      {
        "binding_name": "#form_button_text",
        "binding_type": "collection",
        "binding_collection_name": "form_buttons"
      },
      {
        "binding_type": "view",
        "source_property_name": "(not ((#form_button_text - 'pos#03') = #form_button_text))",
        "target_property_name": "#visible"
      }
    ]
  }
}
```

**Problem:** Need 54 separate templates with hardcoded position checks. Not scalable.

## Conclusion

**Current implementation is already optimal for Bedrock constraints.** Empty buttons are lightweight, JSON UI hides them instantly. Real optimization should focus on:

1. **Cache `getDynamicPropertyIds`** ✅ Done
2. **Reduce inventory display overhead** — Consider `inventory_enabled = false`
3. **Cache engine API calls** — `getComponent`, `getEnchantments`

Position encoding adds complexity without significant performance gain.
