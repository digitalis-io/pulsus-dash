//! Mark descriptions (feature-free; `dash-scene` depends only on these) and, under feature `gpu`,
//! the M1 line pipeline with GPU decimation (plan #68 §3.10), the overlay pipeline (plan #68
//! C2b) and the styled fill pipeline (#405).

pub mod desc;
#[cfg(feature = "gpu")]
mod fill;
#[cfg(feature = "gpu")]
pub mod line;
#[cfg(feature = "gpu")]
mod overlay;

pub use desc::{Area, DrawList, DrawnEvent, Emphasis, FillVertex, MarkItem, OverlayShape, Reveal};
