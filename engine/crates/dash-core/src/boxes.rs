//! The worker's frames that show a scene of boxes (ADR-0100). Such a frame shares id, size, view,
//! pointer and acks with the frame table ([`Frames`](crate::frames::Frames)); here is what it shows
//! instead of a chart: its spec, its content, its fit, and what it last told the page.

use std::collections::BTreeMap;

use dash_marks::boxes::{BoxData, BoxDraw};
use dash_scene::Theme;
use dash_scene::boxes::BoxSpec;
use dash_scene::hover::HoverAt;

use crate::frames::ViewIn;

/// What the frame table knows of a frame at this moment.
#[derive(Clone, Copy, Debug)]
pub struct BoxIn {
    pub css: (f32, f32),
    pub dpr: f32,
    pub view: ViewIn,
    pub hover: HoverAt,
    pub theme: Theme,
}

/// One scene.
#[derive(Debug, Default)]
struct Scene {
    spec: Option<BoxSpec>,
    data: Option<BoxData>,
}

/// The scenes, by frame.
#[derive(Debug, Default)]
pub struct Scenes {
    scenes: BTreeMap<u32, Scene>,
    revs: u64,
}

impl Scenes {
    /// Whether frame `id` shows a scene.
    pub fn has(&self, id: u32) -> bool {
        self.scenes.contains_key(&id)
    }

    pub fn drop_frame(&mut self, id: u32) {
        self.scenes.remove(&id);
    }

    /// A revision no content had yet.
    pub fn next_rev(&mut self) -> u64 {
        self.revs += 1;
        self.revs
    }

    /// Frame `id` shows a scene from now on. None: an unreadable spec, and it shows nothing.
    pub fn set_spec(&mut self, id: u32, spec: Option<BoxSpec>) {
        let s = self.scenes.entry(id).or_default();
        s.spec = spec;
    }

    pub fn set_data(&mut self, id: u32, data: Option<BoxData>) {
        let s = self.scenes.entry(id).or_default();
        s.data = data;
    }

    /// The frame to draw and the events that go with it; None: nothing to show yet.
    pub fn build(&mut self, id: u32, now: &BoxIn, seconds: f64) -> Option<(BoxDraw, Vec<String>)> {
        let _ = (id, now, seconds);
        None
    }

    /// The content of frame `id`.
    pub fn data(&self, id: u32) -> Option<&BoxData> {
        self.scenes.get(&id)?.data.as_ref()
    }

    /// Whether frame `id` changes by itself: dashes run.
    pub fn runs(&self, id: u32) -> bool {
        let _ = id;
        false
    }

    /// The event of a press at (x, y) CSS px on what frame `id` showed last; None before that.
    pub fn press(&self, id: u32, x: f64, y: f64) -> Option<String> {
        let _ = (id, x, y);
        None
    }
}
