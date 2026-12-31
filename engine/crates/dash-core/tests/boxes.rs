//! A frame that shows a scene of boxes (ADR-0100) in the worker's tables: what it draws, when it
//! draws by itself, and what it tells the page.
use dash_core::boxes::Scenes;
use dash_core::frames::Frames;
use dash_core::input::{Decoded, Record};
use dash_scene::boxes::{BoxArrays, BoxSpec};

const ID: u32 = 4;

struct Rig {
    frames: Frames,
    scenes: Scenes,
    seq: u32,
}

impl Rig {
    fn new(moving: bool, speed: f32) -> Self {
        let mut r = Self {
            frames: Frames::new(),
            scenes: Scenes::default(),
            seq: 0,
        };
        assert!(r.frames.create(ID, None));
        let json = format!(
            r#"{{"span":[0,0,10,10],"moving":{moving},"labels":[{{"id":8,"at":[2,1,2]}}],"floors":[{{"y":0}}]}}"#
        );
        r.scenes.set_spec(ID, BoxSpec::from_json(&json).ok());
        let rev = r.scenes.next_rev();
        let data = BoxArrays {
            plan: &[1.0, 1.0, 2.0, 2.0, 0.0, 1.0, 6.0, 6.0, 2.0, 2.0, 0.0, 1.0],
            colour: &[0, 0],
            id: &[8, 9],
            ribbon: &[0.0; 12],
            ribbon_of: &[8, 9],
            ribbon_px: &[1.0],
            ribbon_colour: &[0],
            ribbon_speed: &[speed],
            ..Default::default()
        }
        .read(rev);
        assert!(data.is_ok(), "{data:?}");
        r.scenes.set_data(ID, data.ok());
        r
    }

    fn send(&mut self, rec: Record) {
        self.seq += 1;
        let d = Decoded {
            seq: self.seq,
            t_ms: 0.0,
            rec,
        };
        assert_eq!(self.frames.apply(&d), Some(ID));
    }

    fn size(&mut self, w: f32, h: f32) {
        self.send(Record::Resize {
            frame: ID,
            css_w: w,
            css_h: h,
            dpr: 1.0,
            device_w: w as u32,
            device_h: h as u32,
        });
    }

    fn point(&mut self, at: Option<(f64, f64)>) {
        let (x, y) = at.unwrap_or_default();
        self.send(Record::Overlay {
            frame: ID,
            hover: u8::from(at.is_some()),
            boxed: 0,
            x,
            y,
            key: 0,
            box_x0: 0.0,
            box_x: 0.0,
        });
    }

    fn build(&mut self) -> Option<(dash_marks::boxes::BoxDraw, Vec<String>)> {
        let now = self.frames.box_in(ID)?;
        self.scenes.build(ID, &now, 3.5)
    }

    fn events(&mut self) -> Vec<String> {
        self.build().map(|b| b.1).unwrap_or_default()
    }
}

#[test]
fn nothing_is_drawn_before_a_size_a_spec_and_content() {
    let mut r = Rig::new(false, 0.0);
    assert!(r.build().is_none());
    r.size(0.0, 0.0);
    assert!(r.build().is_none());
    r.size(500.0, 500.0);
    let drawn = r.build();
    assert!(
        drawn.as_ref().is_some_and(|d| d.0.t == 0.0),
        "starts in the plan"
    );
    r.scenes.set_spec(ID, None);
    assert!(r.build().is_none());
    assert!(!r.scenes.has(ID + 1));
}

#[test]
fn places_are_told_when_they_change_only() {
    let mut r = Rig::new(false, 0.0);
    r.size(500.0, 500.0);
    let first = r.events();
    // The name at (2, 2) of 10, then the floor's.
    assert_eq!(first.len(), 1, "{first:?}");
    assert!(
        first[0].starts_with(r#"{"at":[[100.0,100.0,1],["#) && first[0].contains(r#""t":"places""#),
        "{first:?}"
    );
    assert!(r.events().is_empty());
    r.size(1000.0, 500.0);
    assert!(r.events()[0].contains("[200.0,100.0,1]"));
}

#[test]
fn the_box_under_the_pointer_is_told_once_and_outlined() {
    let mut r = Rig::new(false, 0.0);
    r.size(500.0, 500.0);
    let _ = r.events();
    r.point(Some((100.0, 100.0)));
    let (draw, events) = r.build().unwrap_or_else(|| panic!("nothing drawn"));
    assert_eq!(draw.hot, Some(0));
    assert_eq!(events, [r#"{"box":8,"click":false,"id":4,"t":"box"}"#]);
    r.point(Some((101.0, 100.0)));
    assert!(r.events().is_empty());
    r.point(None);
    assert_eq!(
        r.events(),
        [r#"{"box":null,"click":false,"id":4,"t":"box"}"#]
    );
}

#[test]
fn a_press_is_on_what_was_shown() {
    let mut r = Rig::new(false, 0.0);
    assert_eq!(r.scenes.press(ID, 100.0, 100.0), None);
    r.size(500.0, 500.0);
    let _ = r.events();
    let press = |r: &Rig, x| r.scenes.press(ID, x, 350.0).unwrap_or_default();
    assert!(press(&r, 350.0).contains(r#""box":9,"click":true"#));
    assert!(press(&r, 100.0).contains(r#""box":null,"click":true"#));
    // A size not yet drawn doesn't count.
    r.size(1000.0, 500.0);
    assert!(press(&r, 350.0).contains(r#""box":9"#));
}

#[test]
fn only_running_dashes_draw_by_themselves() {
    assert!(Rig::new(true, 1.0).scenes.runs(ID));
    assert!(!Rig::new(true, 0.0).scenes.runs(ID));
    assert!(!Rig::new(false, 1.0).scenes.runs(ID));
    // Held, they lie the same whenever it is drawn.
    let time = |moving| {
        let mut r = Rig::new(moving, 1.0);
        r.size(500.0, 500.0);
        r.build().map(|b| b.0.time)
    };
    assert_eq!((time(true), time(false)), (Some(3.5), Some(0.0)));
}

#[test]
fn other_content_under_a_still_pointer_is_told() {
    let mut r = Rig::new(false, 0.0);
    r.size(500.0, 500.0);
    r.point(Some((100.0, 100.0)));
    assert_eq!(r.events().len(), 2);
    let rev = r.scenes.next_rev();
    let other = BoxArrays {
        plan: &[1.0, 1.0, 2.0, 2.0, 0.0, 1.0],
        colour: &[0],
        id: &[5],
        ..Default::default()
    };
    r.scenes.set_data(ID, other.read(rev).ok());
    let events = r.events();
    assert!(events[0].contains(r#""box":5,"click":false"#), "{events:?}");
}

#[test]
fn a_selected_box_is_outlined_until_another_is_pointed_at() {
    let mut r = Rig::new(false, 0.0);
    r.size(500.0, 500.0);
    let spec = BoxSpec::from_json(r#"{"span":[0,0,10,10],"selected":9}"#);
    r.scenes.set_spec(ID, spec.ok());
    assert_eq!(r.build().and_then(|b| b.0.hot), Some(1));
    r.point(Some((100.0, 100.0)));
    assert_eq!(r.build().and_then(|b| b.0.hot), Some(0));
}
