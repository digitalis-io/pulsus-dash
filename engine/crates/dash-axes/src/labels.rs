//! Axis, threshold and event labels (#69 Part 1, plan §4.1; T02-011, ADR-0022, ADR-0023): ports of
//! Canvas 2D's `heldLabels`, `placeThresholdLabels` and `layoutEventLabels`, measured in the axis
//! face (JetBrains Mono: `label_width`'s advance).

/// One value label as drawn (TS `HeldLabel`): `text` empty = omitted (its gridline stays).
#[derive(Clone, Debug, PartialEq)]
pub struct ValueLabel {
    pub text: String,
    /// Drawn whole inside the plot on a chip.
    pub chip: bool,
}

/// The width of `s` in the axis face, CSS px (unrounded: `measureText`).
pub fn measure(s: &str) -> f64 {
    let _ = s;
    0.0
}

/// TS `heldLabels`: per tick, the full label within `band`, else the compact one, else a chip in
/// the plot (`room` wide), else omitted.
pub fn held_labels(ticks: &[f64], unit: &dash_units::Unit, band: f64, room: f64) -> Vec<ValueLabel> {
    let _ = (ticks, unit, band, room);
    Vec::new()
}
