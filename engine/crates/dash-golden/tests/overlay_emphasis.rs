//! The native overlay render's hover (#687): `page_overlay_list` with a pointer on a line draws
//! that line's emphasis (#535) as the engine's 2D presentation does (`dash-core` `Frames`), so
//! `golden:engine-line`'s hovered `line-50` compares like with like. Away from every line, no
//! emphasis. Draw lists only: no GPU.
use dash_golden::{OverlayAt, PAGE_CSS, page_overlay_list, page_viewport};
use dash_marks::{DrawList, EmphasisMode, MarkItem};
use dash_scene::hover::{HoverAt, hover_at};
use dash_scene::{SelectionIn, Theme};
use pulsus_synth::GalleryLine;

/// The hover modes of the list's Line items.
fn modes(list: &DrawList) -> Vec<EmphasisMode> {
    list.items
        .iter()
        .filter_map(|it| match it {
            MarkItem::Line {
                emphasis: Some(e), ..
            } => Some(e.mode),
            _ => None,
        })
        .collect()
}

#[test]
fn a_native_hover_on_a_line_draws_its_emphasis_as_the_engine_does() {
    let v = page_viewport(GalleryLine::Line50, Theme::Dark, PAGE_CSS, 1.0, None);
    let b = dash_scene::build_frame(&v);
    let Some(pick) = b.pick.as_deref() else {
        panic!("line-50: no pick")
    };
    let p = pick.axis.plot;
    let x = p.x + p.width / 2.0;
    // A pointer on a line (the hover names a lane) and one on none, down the centre column.
    let ys: Vec<f64> = (0..p.height as usize)
        .map(|i| p.y + i as f64 + 0.5)
        .collect();
    let lane_at = |y: f64| hover_at(pick, HoverAt::Pointer { x, y }).and_then(|h| h.lane);
    let on = ys.iter().copied().find(|&y| lane_at(y).is_some());
    let off = ys.iter().copied().find(|&y| lane_at(y).is_none());
    let (Some(on), Some(off)) = (on, off) else {
        panic!("line-50: no column point on a line and off every line")
    };
    let list = |y: f64| {
        page_overlay_list(
            GalleryLine::Line50,
            Theme::Dark,
            PAGE_CSS,
            1.0,
            None,
            OverlayAt {
                hover: Some((x, y)),
                box_x: None,
            },
            &SelectionIn::default(),
        )
    };
    let hovered = modes(&list(on));
    assert!(!hovered.is_empty(), "the hovered line is emphasised");
    assert!(hovered.iter().all(|m| *m == EmphasisMode::Hover));
    assert!(
        modes(&list(off)).is_empty(),
        "no line under the pointer: no emphasis"
    );
}
