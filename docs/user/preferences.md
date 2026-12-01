# Preferences

Your preferences are in the **user menu**: the button with your initials at the right of the page
header. Each is kept for you in this browser and applies at once, without a reload. Open the menu
with a click, or focus the button and press Enter, Space or the Down arrow; move between the
choices with the arrow keys and pick one with Enter or Space. The current choice has a check mark.

## Theme

| Choice | What it does |
|---|---|
| **Dark** (the default) | the dark theme |
| **Light** | the light theme |
| **System** | follows your system's light or dark setting, and changes with it |

## Motion

How much the application moves: charts gliding on a refresh and easing to a new range, popovers and
dialogs zooming in and out, the sidebar sliding.

| Choice | What it does |
|---|---|
| **Follow system** (the default) | full motion, unless your system asks for reduced motion (`prefers-reduced-motion`; on macOS *Reduce motion*, on Windows *Animation effects* off, on GNOME animations turned off) |
| **Full** | full motion, even when your system asks for reduced motion |
| **Reduced** | no animation: a chart cuts straight to its new window, popovers and dialogs appear and disappear at once, whatever your system says |

Choose **Full** if motion is missing although you want it. Some setups report reduced motion to the
browser even when you have not asked for it: a remote desktop session (for example GNOME Remote
Desktop on Linux) and some kiosk or video-wall systems do. A chart's refresh then cuts instead of
gliding.

## Charts

**Patterns on charts** (off by default) draws a texture over each category on pie wedges,
stacked histogram groups, state timeline categories and map groups, and on their legend swatches,
so categories differ by pattern as well as by colour and name. Turn it on if you cannot rely on
colour; it is a toggle, so the menu stays open with the item checked. With it off, charts show clean
colour fills, and every category is still named on the chart, in the legend and in the tooltip.

Patterns are on whatever this setting says when your system uses forced colours (Windows contrast
themes) or asks for more contrast (`prefers-contrast: more`; on macOS *Increase contrast*). Areas
with no data keep their light diagonal hatch either way. In a state timeline, under this setting a
run too narrow for its state glyph gets a thin tick on its top edge.

If the browser blocks storage (some private modes), the choice lasts until you close the page.

Design: [VL-001](../../designs/product/08-visual-language.md#vl-001--dark-first-themes-both-designed)
(theme), [VL-016](../../designs/product/08-visual-language.md#vl-016--reduced-motion) and
[T08-029](../../designs/technical/T08-dom-component-kit.md#t08-029--reduced-motion-has-one-source-of-truth)
(motion), [T21-003](../../designs/technical/T21-time-and-distribution-panels.md#t21-003--encoded-twice)
(patterns on charts). How it is built: [Visual design](../client/visual-design.md#reduced-motion-and-the-motion-preference)
and [Charts](../client/charts.md#patterns-on-charts-opt-in).
