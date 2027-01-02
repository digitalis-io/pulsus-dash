//! unit:hover-parity (plan #68 C2b §5 `hover_parity`, `overlay_item`; INT-033, T25-005): the Rust
//! port of the Canvas 2D hover and click rules (`canvas2d/pick.ts` `hoverAt`, `select.ts`
//! `pickItem`, `data/frames.ts` `seriesName`) gives what the TS gives on the same model
//! (`engine/fixtures/hover.json`, f64 equal by bits), and the overlay item of a hover and a box band
//! is the TS `drawOverlay`'s, in its order.
mod common;
#[path = "../../../tests-common/fixture.rs"]
mod fixture;

use std::sync::Arc;

use dash_scene::hover::{
    Dots, HoverAt, HoverItem, HoverOut, HoverRowOut, PICK_LINE_PX, PickGroup, PickSnap, Source,
    hover_at, nearest_line, nearest_row, overlay_item, pick_item, series_name,
};
use dash_scene::{
    Band, Camera, PlotCamera, PlotRect, Range64, Size64, Theme, ValueAxis, ValueRange, Viewport,
    VisSpec, build_frame,
};
use dash_tokens::{ColourRole, colour, series_palette};
use dash_wire::{Chunk, ChunkBuilder, ChunkId, SeriesMeta};
use pulsus_synth::{GALLERY_WINDOW, GalleryLine, gallery_line};
use serde_json::Value;

fn labels_of(v: &Value) -> Vec<(String, String)> {
    v.as_object()
        .map(|o| {
            o.iter()
                .map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_owned()))
                .collect()
        })
        .unwrap_or_default()
}

fn chunk_of(series: &Value) -> Chunk {
    let mut b = ChunkBuilder::explicit(ChunkId(1 << 63));
    for s in series.as_array().into_iter().flatten() {
        let key = u64::from_str_radix(s["key"].as_str().unwrap_or_default(), 16).unwrap_or(0);
        let meta = SeriesMeta {
            key_hash: key,
            labels: labels_of(&s["labels"]).into(),
        };
        let pushed = b.push_series(meta, Some(&fixture::nums(&s["t"])), &fixture::nums(&s["v"]));
        assert!(pushed.is_ok(), "{pushed:?}");
    }
    b.finish()
}

fn plot_of(v: &Value) -> PlotRect {
    PlotRect {
        x: fixture::num(&v["x"]),
        y: fixture::num(&v["y"]),
        width: fixture::num(&v["width"]),
        height: fixture::num(&v["height"]),
    }
}

/// A value axis over `plot` with the domain `d` (`{min, max}`).
fn axis_of(plot: PlotRect, d: &Value) -> ValueAxis {
    ValueAxis {
        plot,
        domain: Range64 {
            lo: fixture::num(&d["min"]),
            hi: fixture::num(&d["max"]),
        },
        ticks: Vec::new(),
        labels: Vec::new(),
        manual: false,
        band_w: 0.0,
    }
}

/// The snapshot of a fixture case: its chunk, shown series, view and the TS layout's axis; a
/// stack's own values (`raw`, #583 H2) and a second axis group (`second`, #583 H3–H5: its source
/// indices, held in its own chunk in its own axis's units, and its axis domain).
fn snap_of(r: &Value) -> PickSnap {
    let chunk = chunk_of(&r["series"]);
    let plot = plot_of(&r["plot"]);
    let raw = r["raw"].as_array().map(|rows| {
        let all: Vec<f64> = rows.iter().flat_map(fixture::nums).collect();
        Arc::<[f64]>::from(all)
    });
    let second: Option<Vec<u32>> = r["second"]["index"]
        .as_array()
        .map(|ix| ix.iter().map(|i| i.as_u64().unwrap_or(0) as u32).collect());
    let (first_index, second) = match second {
        None => (None, None),
        Some(index) => {
            let first: Vec<u32> = (0..chunk.series.len() as u32)
                .filter(|s| !index.contains(s))
                .collect();
            let idx: Vec<usize> = index.iter().map(|i| *i as usize).collect();
            let group = PickGroup {
                chunk: Arc::new(dash_scene::forms::subset(&chunk, &idx, 2)),
                shown: index.len() as u32,
                axis: axis_of(plot, &r["second"]["domain"]),
                raw: None,
                index,
            };
            (Some(first), Some(group))
        }
    };
    PickSnap {
        colours: Default::default(),
        chunk: Arc::new(chunk),
        shown: r["shown"].as_u64().unwrap_or(0) as u32,
        view: Range64 {
            lo: fixture::num(&r["view"]["lo"]),
            hi: fixture::num(&r["view"]["hi"]),
        },
        axis: axis_of(plot, &r["domain"]),
        raw,
        three_d: None,
        first_index,
        second,
    }
}

fn same(a: f64, b: f64, what: &str) {
    assert!(fixture::same(a, b), "{what}: {a:?} vs {b:?}");
}

fn check_hover(got: Option<&HoverOut>, want: &Value, what: &str) {
    let Some(got) = got else {
        assert!(want.is_null(), "{what}: none, want {want}");
        return;
    };
    assert!(!want.is_null(), "{what}: {got:?}, want null");
    let source = match got.source {
        Source::Pointer => "pointer",
        Source::Keyboard => "keyboard",
    };
    assert_eq!(
        source,
        want["source"].as_str().unwrap_or_default(),
        "{what}"
    );
    same(got.t_ms, fixture::num(&want["tMs"]), what);
    same(got.x_css, fixture::num(&want["xCss"]), what);
    same(got.y_css, fixture::num(&want["yCss"]), what);
    // #535: the hovered line (TS `nearestLine`), absent for none and for the keyboard.
    assert_eq!(got.lane.as_deref(), want["lane"].as_str(), "{what}: lane");
    // #583 (T27-016): the row nearest the pointer's y, on a pointer hover only.
    assert_eq!(
        got.nearest.as_deref(),
        want["nearest"].as_str(),
        "{what}: nearest"
    );
    // T27-016: where the dot of the one in hand is.
    match (got.point_y, want["pointY"].as_f64()) {
        (Some(a), Some(b)) => assert_eq!(a.to_bits(), b.to_bits(), "{what}: point y"),
        (a, b) => assert_eq!(a, b, "{what}: point y"),
    }
    let rows = want["rows"].as_array().cloned().unwrap_or_default();
    assert_eq!(got.rows.len(), rows.len(), "{what}: rows");
    for (g, w) in got.rows.iter().zip(&rows) {
        assert_eq!(g.key, w["key"].as_str().unwrap_or_default(), "{what}");
        assert_eq!(g.name, w["name"].as_str().unwrap_or_default(), "{what}");
        assert_eq!(
            u64::from(g.colour_index),
            w["colourIndex"].as_u64().unwrap_or(99),
            "{what}"
        );
        same(g.value, fixture::num(&w["value"]), what);
    }
}

fn check_item(got: Option<&HoverItem>, want: &Value, what: &str) {
    let Some(HoverItem::Point { key, t_ms, value }) = got else {
        assert!(want.is_null(), "{what}: none, want {want}");
        return;
    };
    assert_eq!(want["kind"].as_str(), Some("point"), "{what}");
    assert_eq!(key, want["key"].as_str().unwrap_or_default(), "{what}");
    same(*t_ms, fixture::num(&want["tMs"]), what);
    same(*value, fixture::num(&want["value"]), what);
}

#[test]
fn hover_parity() {
    let rows = fixture::load("hover.json");
    assert!(rows.len() >= 7, "hover.json has {} cases", rows.len());
    let (mut hovers, mut picks, mut names) = (0, 0, 0);
    for r in &rows {
        let case = r["case"].as_str().unwrap_or_default();
        if case == "names" {
            for n in r["names"].as_array().into_iter().flatten() {
                let got = series_name(&labels_of(&n["labels"]));
                assert_eq!(got, n["name"].as_str().unwrap_or_default(), "{n}");
                names += 1;
            }
            continue;
        }
        let s = snap_of(r);
        for (k, h) in r["hovers"].as_array().into_iter().flatten().enumerate() {
            let at = match (&h["key"], &h["p"]) {
                (Value::Number(i), _) => HoverAt::Key(i.as_u64().unwrap_or(0) as u32),
                (_, Value::Object(_)) => HoverAt::Pointer {
                    x: fixture::num(&h["p"]["x"]),
                    y: fixture::num(&h["p"]["y"]),
                },
                _ => HoverAt::None,
            };
            let got = hover_at(&s, at);
            check_hover(got.as_ref(), &h["out"], &format!("{case} hover {k} {at:?}"));
            hovers += 1;
        }
        for (k, p) in r["picks"].as_array().into_iter().flatten().enumerate() {
            let (x, y) = (fixture::num(&p["p"]["x"]), fixture::num(&p["p"]["y"]));
            let got = pick_item(&s, x, y);
            check_item(
                got.as_ref(),
                &p["out"],
                &format!("{case} pick {k} ({x}, {y})"),
            );
            picks += 1;
        }
    }
    // 200 seeded pointers over the cases, each hovered and clicked; three key indices per case.
    assert!(hovers >= 200 + 3 * 6, "{hovers} hovers");
    assert!(picks >= 200, "{picks} picks");
    assert!(names >= 6, "{names} names");
}

/// The line-50 frame at 1118×240 on a manual axis 0..5 (dark): its snapshot.
fn line50_manual(max: f64) -> Arc<PickSnap> {
    let (chunk, mut spec) = gallery_line(GalleryLine::Line50, GALLERY_WINDOW);
    spec.value_range = Some(ValueRange { min: 0.0, max });
    let spec = VisSpec::Line(spec);
    let v = Viewport {
        id: 1,
        frame_id: None,
        css: Size64 {
            w: 1118.0,
            h: 240.0,
        },
        dpr: 1.0,
        theme: Theme::Dark,
        camera: Camera::Plot2D(PlotCamera::idle(Range64::from(GALLERY_WINDOW), &spec)),
        spec,
        data: Some(Arc::new(chunk)),
        band: Band::Measure,
        events: std::sync::Arc::from([]),
        selection: Default::default(),
        fit: None,
        fade: None,
        stacked: None,
        view: Default::default(),
    };
    let b = build_frame(&v);
    assert!(b.stage.is_some(), "a stage");
    let Some(pick) = b.pick else {
        panic!("build_frame: no pick with a stage")
    };
    pick
}

#[test]
fn overlay_item_shapes() {
    use dash_marks::{MarkItem, OverlayShape};
    let s = line50_manual(5.0);
    let plot = s.axis.plot;
    let xs = plot.x + 0.3 * plot.width;
    let Some(h) = hover_at(
        &s,
        HoverAt::Pointer {
            x: xs,
            y: plot.y + plot.height / 2.0,
        },
    ) else {
        panic!("no hover at xs(0.3)")
    };
    assert!(h.x_css.fract() != 0.0, "precondition: an unrounded x");
    let outside: Vec<usize> = (0..h.rows.len())
        .filter(|&k| {
            let y = s.axis.y(h.rows[k].value);
            !(y >= plot.y && y <= plot.y + plot.height)
        })
        .collect();
    assert!(
        outside.contains(&9),
        "precondition: row 9 outside, {outside:?}"
    );
    let MarkItem::Overlay { shapes } =
        overlay_item(&s, Some(&h), Dots::All, Some((100.0, 40.0)), Theme::Dark)
    else {
        panic!("not an overlay item")
    };
    let pal = series_palette(Theme::Dark);
    let mut want = vec![OverlayShape::Rect {
        css: [
            dash_units::js_round(h.x_css) as f32,
            plot.y as f32,
            1.0,
            plot.height as f32,
        ],
        colour: colour(Theme::Dark, ColourRole::TextMuted),
    }];
    for (k, r) in h.rows.iter().enumerate() {
        if outside.contains(&k) {
            continue;
        }
        want.push(OverlayShape::Disc {
            centre: [h.x_css as f32, s.axis.y(r.value) as f32],
            r_css: 3.0,
            colour: pal[usize::from(r.colour_index)],
        });
    }
    want.push(OverlayShape::Rect {
        css: [40.0, plot.y as f32, 60.0, plot.height as f32],
        colour: colour(Theme::Dark, ColourRole::Brush),
    });
    assert_eq!(shapes, want);
    // One dot (T27-016): a row's alone; none without a key.
    let s = line50_manual(1000.0);
    let y = plot.y + plot.height / 2.0;
    let Some(h) = hover_at(&s, HoverAt::Pointer { x: xs, y }) else {
        panic!("no hover")
    };
    let discs = |dots| {
        let MarkItem::Overlay { shapes } = overlay_item(&s, Some(&h), dots, None, Theme::Dark)
        else {
            panic!("not an overlay item")
        };
        let of = |s: &&OverlayShape| matches!(s, OverlayShape::Disc { .. });
        shapes.iter().filter(of).count()
    };
    assert_eq!(discs(Dots::All), h.rows.len());
    assert_eq!(discs(Dots::One(Some(h.rows[3].key.as_str()))), 1);
    assert_eq!(discs(Dots::One(None)), 0);
    // No hover and no box: nothing.
    let MarkItem::Overlay { shapes } = overlay_item(&s, None, Dots::All, None, Theme::Light) else {
        panic!("not an overlay item")
    };
    assert!(shapes.is_empty());
}

/// Two series over 12:00–13:00 at 61 samples on 0..30, on a 600×300 plot at (0, 0): a1 rising
/// `i/2`, a2 flat at 20.
fn two_lines() -> PickSnap {
    let t0 = 1_795_089_600_000.0;
    let ts: Vec<f64> = (0..61).map(|i| t0 + f64::from(i) * 60_000.0).collect();
    let mut b = ChunkBuilder::explicit(ChunkId(1 << 63));
    for (key, f) in [(0xa1u64, 0.5f64), (0xa2, 0.0)] {
        let vs: Vec<f64> = (0..61)
            .map(|i| if f > 0.0 { f64::from(i) * f } else { 20.0 })
            .collect();
        let meta = SeriesMeta {
            key_hash: key,
            labels: Vec::new().into(),
        };
        assert!(b.push_series(meta, Some(&ts), &vs).is_ok());
    }
    PickSnap {
        colours: Default::default(),
        chunk: Arc::new(b.finish()),
        shown: 2,
        view: Range64 {
            lo: t0,
            hi: t0 + 3_600_000.0,
        },
        axis: ValueAxis {
            plot: PlotRect {
                x: 0.0,
                y: 0.0,
                width: 600.0,
                height: 300.0,
            },
            domain: Range64 { lo: 0.0, hi: 30.0 },
            ticks: Vec::new(),
            labels: Vec::new(),
            manual: false,
            band_w: 0.0,
        },
        raw: None,
        three_d: None,
        first_index: None,
        second: None,
    }
}

/// #535 `nearest_line`: the line under the pointer within 8 CSS px, between samples too; the
/// nearer of two; none beyond the threshold; the pointer hover carries it, the keyboard none.
#[test]
fn nearest_line_picks() {
    let s = two_lines();
    let y = |v: f64| s.axis.y(v);
    // a1 at minute 10.5 (between samples) is 5.25; a2 is 20 everywhere.
    let x = 105.0;
    assert_eq!(
        nearest_line(&s, x, y(5.25) + 3.0).as_deref(),
        Some("00000000000000a1")
    );
    assert_eq!(
        nearest_line(&s, x, y(20.0) - 6.0).as_deref(),
        Some("00000000000000a2")
    );
    assert_eq!(nearest_line(&s, x, y(20.0) - PICK_LINE_PX - 1.0), None);
    // Where they cross (minute 40, value 20) the earlier series; a minute on, the nearer.
    assert_eq!(
        nearest_line(&s, 400.0, y(20.0)).as_deref(),
        Some("00000000000000a1")
    );
    assert_eq!(
        nearest_line(&s, 410.0, y(20.0)).as_deref(),
        Some("00000000000000a2")
    );
    let h = hover_at(&s, HoverAt::Pointer { x, y: y(5.25) });
    assert_eq!(h.and_then(|h| h.lane).as_deref(), Some("00000000000000a1"));
    let k = hover_at(&s, HoverAt::Key(10));
    assert_eq!(k.and_then(|h| h.lane), None);
}

/// The `hover.json` case `name`'s snapshot.
fn case(name: &str) -> PickSnap {
    let rows = fixture::load("hover.json");
    let Some(r) = rows.iter().find(|r| r["case"].as_str() == Some(name)) else {
        panic!("hover.json has no case {name}")
    };
    snap_of(r)
}

const KA: &str = "00000000000000a1";
const KB: &str = "00000000000000b2";

/// The CSS x of time `t` on `s`'s plot.
fn x_at(s: &PickSnap, t: f64) -> f64 {
    let p = s.axis.plot;
    p.x + (t - s.view.lo) / (s.view.hi - s.view.lo) * p.width
}

fn pointer(s: &PickSnap, x: f64, y: f64) -> HoverOut {
    hover_at(s, HoverAt::Pointer { x, y }).unwrap_or_else(|| panic!("no hover at ({x}, {y})"))
}

fn picked(s: &PickSnap, x: f64, y: f64) -> Option<String> {
    pick_item(s, x, y).map(|HoverItem::Point { key, .. }| key)
}

fn keys(h: &HoverOut) -> Vec<&str> {
    h.rows.iter().map(|r| r.key.as_str()).collect()
}

/// #583 `nearest_row` (T27-016): the finite row nearest the pointer's y, ties to the earlier.
#[test]
fn nearest_row_rule() {
    let row = |key: &str, value: f64, drawn: Option<f64>| HoverRowOut {
        key: key.to_owned(),
        name: key.to_owned(),
        colour_index: 0,
        value,
        drawn,
        on_second: false,
    };
    let rows = [
        row("x", 5.0, Some(f64::NAN)),
        row("y", f64::NAN, None),
        row("z", 20.0, None),
        row("w", 20.0, None),
    ];
    let y = |r: &HoverRowOut| 300.0 - r.drawn_value() * 7.5;
    assert_eq!(
        nearest_row(&rows, y, 300.0).map(|r| r.key.as_str()),
        Some("z")
    );
    assert_eq!(nearest_row(&rows[..2], y, 300.0), None);
}

/// #583 H1–H5 (`unit:hover-parity`, T27-016, T27-006): a tie, a stack measured at its top, a
/// second axis group measured on its own axis, and a right-axis series first giving the reference
/// times; the click picks the `nearest` row.
#[test]
fn tooltip_nearest_cases() {
    // H1: a tie goes to the earlier series.
    let s = case("H1-tie");
    let x = x_at(&s, s.view.lo + 150_000.0);
    let h = pointer(&s, x, s.axis.y(20.0));
    assert_eq!(h.nearest.as_deref(), Some(KA));
    assert_eq!(h.lane.as_deref(), Some(KA));
    // H2: the stack's tops 10 and 20; b is nearest at 20, the rows' values their own.
    let s = case("H2-stack");
    let h = pointer(&s, x_at(&s, s.view.lo + 150_000.0), s.axis.y(20.0));
    assert_eq!(h.nearest.as_deref(), Some(KB));
    assert_eq!(
        h.rows.iter().map(|r| r.value).collect::<Vec<_>>(),
        [10.0, 10.0]
    );
    // H3, H4: L = 100 on the left 0–100, R = 1 on the right 0–2.
    let s = case("H3-right");
    let Some(second) = s.second.as_ref() else {
        panic!("H3: no second group")
    };
    let x = x_at(&s, s.view.lo + 150_000.0);
    let y_r = second.axis.y(1.0);
    let h = pointer(&s, x, y_r);
    assert_eq!(keys(&h), [KA, KB]);
    assert_eq!(h.lane.as_deref(), Some(KB));
    assert_eq!(h.nearest.as_deref(), Some(KB));
    assert_eq!(picked(&s, x, y_r).as_deref(), Some(KB));
    let h = pointer(&s, x, y_r + 30.0);
    assert_eq!(h.lane, None);
    assert_eq!(h.nearest.as_deref(), Some(KB));
    // H5: R first (60 s steps from t0 + 30 s), L second (15 s steps): t0 + 40 s snaps to R's
    // t0 + 30 s, where L has a sample too.
    let s = case("H5-right-first");
    let Some(second) = s.second.as_ref() else {
        panic!("H5: no second group")
    };
    let x = x_at(&s, s.view.lo + 40_000.0);
    let y_r = second.axis.y(1.0);
    let h = pointer(&s, x, y_r);
    assert!(fixture::same(h.t_ms, s.view.lo + 30_000.0), "{}", h.t_ms);
    assert_eq!(keys(&h), [KB, KA]);
    assert_eq!(h.lane.as_deref(), Some(KB));
    assert_eq!(h.nearest.as_deref(), Some(KB));
    assert_eq!(picked(&s, x, y_r).as_deref(), Some(KB));
    let h = pointer(&s, x, y_r + 30.0);
    assert_eq!(h.lane, None);
    assert_eq!(h.nearest.as_deref(), Some(KB));
    // The keyboard has no `nearest`.
    let k = hover_at(&s, HoverAt::Key(1)).unwrap_or_else(|| panic!("no key hover"));
    assert_eq!(k.nearest, None);
    assert_eq!(keys(&k), [KB, KA]);
}

// --- #583 H6–H8: 3D rows (T27-016, T27-006) --------------------------------------------------

const CSS3: Size64 = Size64 {
    w: 1000.0,
    h: 400.0,
};
const KEY0: u64 = 0x6900_0000_0000_0000;

/// A chunk of series `s` with samples at `T0 + t` (seconds) of `value(s)`.
fn chunk3(times: &[&[f64]], value: impl Fn(usize) -> f64) -> Arc<Chunk> {
    let mut b = ChunkBuilder::explicit(ChunkId(0x583));
    for (s, ts) in times.iter().enumerate() {
        let t: Vec<f64> = ts.iter().map(|x| common::T0 + 1000.0 * x).collect();
        let meta = SeriesMeta {
            key_hash: KEY0 + s as u64,
            labels: vec![("pod".into(), format!("p{s}"))].into(),
        };
        if let Err(e) = b.push_series(meta, Some(&t), &vec![value(s); t.len()]) {
            panic!("{e}");
        }
    }
    Arc::new(b.finish())
}

/// A line of `cap` series in 2D, those of `right` on a right axis, over T0 … T0 + 1 h, in the 3D
/// oblique pose (`three_d`) or in 2D.
fn view3(data: Arc<Chunk>, cap: u32, right: &[u64], three_d: bool) -> Viewport {
    let styles: Vec<String> = right
        .iter()
        .map(|s| format!(r#""{:016x}":{{"axis":"right"}}"#, KEY0 + s))
        .collect();
    let json = format!(
        r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}},"axes":[{{"side":"left"}},{{"side":"right"}}],"seriesStyle":{{{}}}}}"#,
        styles.join(",")
    );
    let mut spec = VisSpec::from_json(&json).unwrap_or_else(|e| panic!("{e}"));
    if let VisSpec::Line(l) = &mut spec {
        l.max_series = cap;
    }
    let window = Range64 {
        lo: common::T0,
        hi: common::T0 + 3_600_000.0,
    };
    let plot = PlotCamera::idle(window, &spec);
    let mut v = Viewport {
        id: 1,
        frame_id: None,
        css: CSS3,
        dpr: 1.0,
        theme: Theme::Dark,
        camera: Camera::Plot2D(plot),
        spec,
        data: Some(data),
        band: Band::Measure,
        events: Arc::from([]),
        selection: Default::default(),
        fit: None,
        fade: None,
        stacked: None,
        view: dash_scene::ViewInputs {
            p: if three_d { 1.0 } else { 0.0 },
            ..dash_scene::ViewInputs::default()
        },
    };
    if three_d {
        let stage = build_frame(&v).stage.unwrap_or_else(|| panic!("no stage"));
        let a = stage.plot.width / stage.plot.height;
        v.camera = Camera::Orbit3D(dash_scene::OrbitCamera::oblique_pose(
            plot,
            a,
            stage.box_depth,
        ));
    }
    v
}

/// The CSS point of series `s`'s sample nearest `T0 + t` seconds, on its lane.
fn point3(v: &Viewport, s: u64, t: f64) -> (f64, f64) {
    let b = build_frame(v);
    let snap = b.pick.unwrap_or_else(|| panic!("no pick"));
    let p3 = snap
        .three_d
        .as_ref()
        .unwrap_or_else(|| panic!("no 3D pick"));
    let at = common::T0 + 1000.0 * t;
    let (z, y) = p3
        .lane_and_y(KEY0 + s, at)
        .unwrap_or_else(|| panic!("{s} not drawn"));
    let plot = b.stage.unwrap_or_else(|| panic!("no stage")).plot;
    let frac = (at - p3.view.lo) / (p3.view.hi - p3.view.lo);
    let world = glam::DVec3::new(frac * plot.width / plot.height, y, z);
    let p = dash_scene::camera::world_to_css(&v.camera, CSS3, &plot, world)
        .unwrap_or_else(|| panic!("behind"));
    (p.x, p.y)
}

fn hover3(v: &Viewport, at: HoverAt) -> Option<HoverOut> {
    let b = build_frame(v);
    let snap = b.pick.unwrap_or_else(|| panic!("no pick"));
    dash_scene::hover::hover_at_3d(
        &snap,
        &v.camera,
        &dash_scene::hover::PickView::at(v.view.p),
        CSS3,
        at,
    )
}

fn hover2(v: &Viewport, at: HoverAt) -> Option<HoverOut> {
    let b = build_frame(v);
    let snap = b.pick.unwrap_or_else(|| panic!("no pick"));
    hover_at(&snap, at)
}

fn hex(s: u64) -> String {
    format!("{:016x}", KEY0 + s)
}

fn owned(h: &HoverOut) -> Vec<String> {
    h.rows.iter().map(|r| r.key.clone()).collect()
}

fn row_value(h: &HoverOut, s: u64) -> Option<f64> {
    h.rows.iter().find(|r| r.key == hex(s)).map(|r| r.value)
}

/// H6: a late right group (all beyond the 2D cap): a 3D pointer on a right lane has its row and
/// lane; the keyboard keeps the 2D rows, no lane.
#[test]
fn h6_late_right_group_lane_has_its_row() {
    let ts: Vec<f64> = (0..31).map(|k| 120.0 * f64::from(k)).collect();
    let data = chunk3(&[&ts, &ts, &ts, &ts], |s| [10.0, 30.0, 1000.0, 2000.0][s]);
    let v = view3(data, 2, &[2, 3], true);
    let (x, y) = point3(&v, 3, 1800.0);
    let h = hover3(&v, HoverAt::Pointer { x, y }).unwrap_or_else(|| panic!("no hover"));
    assert_eq!(h.lane, Some(hex(3)));
    assert_eq!(row_value(&h, 3), Some(2000.0));
    assert_eq!(h.nearest, None);
    let k = hover3(&v, HoverAt::Key(15)).unwrap_or_else(|| panic!("no key hover"));
    assert_eq!(k.lane, None);
    assert_eq!(owned(&k), [hex(0), hex(1)]);
}

/// H7: a partly late right group (1 in 2D, 2 beyond): a 3D-only lane has its row; 2D hovers keep
/// the 2D rows (series 0 on the left, series 1 on the right).
#[test]
fn h7_partly_late_group_lane_has_its_row() {
    let ts: Vec<f64> = (0..31).map(|k| 120.0 * f64::from(k)).collect();
    let data = chunk3(&[&ts, &ts, &ts, &ts], |s| [10.0, 1000.0, 1500.0, 2000.0][s]);
    let v = view3(data.clone(), 2, &[1, 2, 3], true);
    let (x, y) = point3(&v, 3, 1800.0);
    let h = hover3(&v, HoverAt::Pointer { x, y }).unwrap_or_else(|| panic!("no hover"));
    assert_eq!(h.lane, Some(hex(3)));
    assert_eq!(row_value(&h, 3), Some(2000.0));
    let v2 = view3(data, 2, &[1, 2, 3], false);
    let k = hover2(&v2, HoverAt::Key(15)).unwrap_or_else(|| panic!("no 2D key hover"));
    assert_eq!(owned(&k), [hex(0), hex(1)]);
    assert_eq!(row_value(&k, 1), Some(1000.0));
}

/// H8: the picked lane's sample time is the hover's; the other rows are each series' sample
/// nearest it within half its own mean step: S0 (0 s, 100 s) at 0 s; S2 (0 s, 20 s) none.
#[test]
fn h8_rows_at_the_picked_samples_time() {
    let data = chunk3(&[&[0.0, 100.0], &[40.0, 41.0], &[0.0, 20.0]], |s| {
        [10.0, 50.0, 90.0][s]
    });
    let v = view3(data, 1, &[], true);
    let (x, y) = point3(&v, 1, 40.0);
    let h = hover3(&v, HoverAt::Pointer { x, y }).unwrap_or_else(|| panic!("no hover"));
    assert_eq!(h.lane, Some(hex(1)));
    assert!(fixture::same(h.t_ms, common::T0 + 40_000.0), "{}", h.t_ms);
    assert_eq!(row_value(&h, 1), Some(50.0));
    assert_eq!(row_value(&h, 0), Some(10.0));
    assert_eq!(row_value(&h, 2), None);
    assert_eq!(owned(&h), [hex(0), hex(1)]);
}

/// #583 review r1: in 3D the keyboard keeps the 2D rows: primary-axis series beyond the 2D cap
/// (3D-only lanes) have none, unsplit and split; the 3D pointer still reads them.
#[test]
fn keyboard_3d_keeps_the_2d_rows_of_the_primary_group() {
    let ts: Vec<f64> = (0..31).map(|k| 120.0 * f64::from(k)).collect();
    // Unsplit: three primary series, a 2D cap of one.
    let data = chunk3(&[&ts, &ts, &ts], |s| [10.0, 30.0, 50.0][s]);
    let v = view3(data, 1, &[], true);
    let k = hover3(&v, HoverAt::Key(15)).unwrap_or_else(|| panic!("no key hover"));
    assert_eq!(owned(&k), [hex(0)]);
    assert_eq!(k.lane, None);
    let (x, y) = point3(&v, 2, 1800.0);
    let h = hover3(&v, HoverAt::Pointer { x, y }).unwrap_or_else(|| panic!("no hover"));
    assert_eq!(h.lane, Some(hex(2)));
    assert_eq!(row_value(&h, 2), Some(50.0));
    // Split: series 0, 2 and 3 on the left, 1 on the right, a 2D cap of two (0 and 1 in 2D).
    let data = chunk3(&[&ts, &ts, &ts, &ts], |s| [10.0, 1000.0, 30.0, 50.0][s]);
    let v = view3(data, 2, &[1], true);
    let k = hover3(&v, HoverAt::Key(15)).unwrap_or_else(|| panic!("no key hover"));
    assert_eq!(owned(&k), [hex(0), hex(1)]);
    let (x, y) = point3(&v, 3, 1800.0);
    let h = hover3(&v, HoverAt::Pointer { x, y }).unwrap_or_else(|| panic!("no hover"));
    assert_eq!(h.lane, Some(hex(3)));
    assert_eq!(row_value(&h, 3), Some(50.0));
}
