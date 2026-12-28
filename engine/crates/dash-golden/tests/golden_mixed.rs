//! #565 (T27-010, T28 §4.3): series with styles of their own, rendered on lavapipe on both tiers.
//!
//! - `every_fill_lies_under_every_line`: whatever the series' order, an opaque fill covers neither
//!   the bars nor a line, in the flat picture and at the front pose;
//! - `the_morph_starts_at_the_2d_picture`: at p = 0.001 the mixed page is as near its 2D
//!   picture as a two-axis page of one style is.
mod common;

use common::*;
use dash_golden::depth::{Pose, render_3d, render_morph_start};
use dash_golden::flip_mean;
use dash_golden::style3d::{Scene, chunk_of, dump, render_with, rgb, samples};
use dash_gpu::Tier;
use dash_marks::line::RendererOptions;
use dash_marks::{DrawList, MarkItem};
use dash_scales::Range64;
use dash_scene::{LineSpec, SeriesStyle, Theme};

fn styled(spec: &mut LineSpec, styles: &[&str]) {
    spec.area = false;
    for (k, s) in styles.iter().enumerate() {
        let own = Some(ok(serde_json::from_str(s), s));
        let style = SeriesStyle {
            axis: None,
            own,
            colour: None,
        };
        spec.series_style.insert(format!("{k:016x}"), style);
    }
}

/// The colour of the stroke of width `width`.
fn stroke_colour(list: &DrawList, width: f32) -> [u8; 3] {
    let found = list.items.iter().find_map(|i| match i {
        MarkItem::Line {
            width_css,
            colour_slots,
            ..
        } if *width_css == width => colour_slots.first().copied(),
        _ => None,
    });
    let Some(slot) = found else {
        panic!("no stroke of width {width}")
    };
    let c = list.palette[slot as usize].0;
    [c[0], c[1], c[2]]
}

fn near(a: [u8; 3], b: [u8; 3]) -> bool {
    a.iter().zip(b).all(|(x, y)| x.abs_diff(y) <= 6)
}

#[test]
fn every_fill_lies_under_every_line() {
    const LINE: &str = r#"{"fill":null,"stack":null,"width":6}"#;
    const BARS: &str = r#"{"draw":"bars","fill":{"opacity":100,"gradient":"none"},"stack":null,"bar":{"width":1,"align":"centre"}}"#;
    const FILL: &str = r#"{"fill":{"opacity":100,"gradient":"none"},"stack":null,"width":2}"#;
    let y = Range64 { lo: 0.0, hi: 100.0 };
    for tier in [Tier::T1, Tier::T2] {
        let gpu = ctx(tier);
        // The line first in the data, then last.
        for (order, styles, levels) in [
            ("line first", [LINE, BARS, FILL], [30.0, 60.0, 90.0]),
            ("line last", [FILL, BARS, LINE], [90.0, 60.0, 30.0]),
        ] {
            for pose in [Pose::Flat, Pose::FrontOrtho] {
                let what = format!("{tier:?} {order} {pose:?}");
                let chunk = chunk_of(0x565, &levels.map(|v| samples(30, move |_| v)));
                let scene = ok(
                    Scene::with(chunk, "{}", y, pose, |s| styled(s, &styles)),
                    &what,
                );
                let mut list = scene.list();
                list.view.scene.strength = 0.0;
                let (img, _) = render_with(&gpu, &list, RendererOptions::default());
                dump(&img, &what);
                let at = |v: f64| match scene.at(&list, 310.0, v, 0.0) {
                    Some(p) => rgb(&img, p),
                    None => panic!("{what}: off the canvas"),
                };
                let line = stroke_colour(&list, 6.0);
                assert!(near(at(30.0), line), "{what}: {:?} {line:?}", at(30.0));
                // The bar over the fill, and the fill alone above it.
                let (bar, fill) = (at(45.0), at(75.0));
                assert!(near(fill, stroke_colour(&list, 2.0)), "{what}: {fill:?}");
                assert!(!near(bar, fill) && !near(bar, line), "{what}: {bar:?}");
            }
        }
    }
}

/// The first frame of the morph has the lanes' own strokes and backdrop, so its distance from the
/// flat picture is not 0 on any page: a mixed page's is no more than a one-style page's.
#[test]
fn the_morph_starts_at_the_2d_picture() {
    for tier in [Tier::T1, Tier::T2] {
        let gpu = ctx(tier);
        for theme in [Theme::Dark, Theme::Light] {
            let jump = |id: &str| {
                let flat = ok(render_3d(&gpu, id, theme, Pose::Flat), "flat");
                let start = ok(render_morph_start(&gpu, id, theme, 0.001), "p");
                flip_mean(&flat, &start, &[])
            };
            let (mixed, plain) = (jump("style-mixed"), jump("line-two-axes"));
            assert!(
                mixed <= plain + 0.001,
                "{tier:?} {theme:?}: mean FLIP {mixed} against {plain}"
            );
        }
    }
}
