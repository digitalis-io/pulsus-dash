//! The worker's frames that show a scene of boxes (ADR-0100). Such a frame shares id, size, view,
//! pointer and acks with the frame table ([`Frames`](crate::frames::Frames)); here is what it shows
//! instead of a chart: its spec, its content, its fit, and what it last told the page.

use std::collections::BTreeMap;

use dash_marks::boxes::{BoxAt, BoxData, BoxDraw};
use dash_scene::boxes::{BoxCamera, BoxFit, BoxSpec, BoxView, draw_of, floors_of};
use dash_scene::hover::HoverAt;
use dash_scene::{Projection, Size64, Theme};
use glam::DVec2;

use crate::events;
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
    floors: Vec<BoxAt>,
    /// The fit to a canvas of this size; None once spec or content changed.
    fit: Option<(Size64, BoxFit)>,
    /// The camera drawn last: a press is on what it showed.
    camera: Option<BoxCamera>,
    /// The names' places and the box under the pointer as told last.
    places: String,
    told: Option<u32>,
    /// What both were found for, and the box found under the pointer: neither is looked for again
    /// while only dashes run.
    found: Option<(BoxCamera, HoverAt)>,
    under: Option<usize>,
}

/// The scenes, by frame.
#[derive(Debug, Default)]
pub struct Scenes {
    scenes: BTreeMap<u32, Scene>,
    revs: u64,
}

fn view_of(spec: &BoxSpec, v: ViewIn) -> BoxView {
    let (t, pose) = match v {
        ViewIn::Flat => return BoxView::home(spec, 0.0),
        ViewIn::Morph { t, pose, .. } => (t, pose),
        ViewIn::Orbit { pose } => (1.0, pose),
    };
    let home = BoxView::home(spec, t);
    BoxView {
        t,
        yaw: pose.yaw,
        pitch: pose.pitch,
        distance: pose.distance,
        target: pose.target,
        fov: match pose.projection {
            Projection::Perspective { fov_y } | Projection::Upright { fov_y } => fov_y,
            _ => home.fov,
        },
    }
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
        // Only these move the fit; a focus must not work it out again.
        let same = match (&s.spec, &spec) {
            (Some(a), Some(b)) => a.span == b.span && a.floors == b.floors && a.home == b.home,
            _ => false,
        };
        if !same {
            s.fit = None;
        }
        s.spec = spec;
        s.found = None;
    }

    pub fn set_data(&mut self, id: u32, data: Option<BoxData>) {
        let s = self.scenes.entry(id).or_default();
        s.data = data;
        s.fit = None;
        s.found = None;
    }

    /// The frame to draw and the events that go with it; None: nothing to show yet.
    pub fn build(&mut self, id: u32, now: &BoxIn, seconds: f64) -> Option<(BoxDraw, Vec<String>)> {
        let s = self.scenes.get_mut(&id)?;
        let (spec, data) = (s.spec.as_ref()?, s.data.as_ref()?);
        let css = Size64 {
            w: f64::from(now.css.0),
            h: f64::from(now.css.1),
        };
        let fit = match &s.fit {
            Some((at, f)) if *at == css => *f,
            _ => {
                s.floors = floors_of(spec, data);
                let f = BoxFit::new(spec, data, &s.floors, css)?;
                s.fit = Some((css, f));
                f
            }
        };
        let camera = BoxCamera::new(&fit, &view_of(spec, now.view));
        s.camera = Some(camera);
        let mut out = Vec::new();
        if s.found != Some((camera, now.hover)) {
            s.found = Some((camera, now.hover));
            s.under = match now.hover {
                HoverAt::Pointer { x, y } => camera.hit(data, DVec2::new(x, y)).map(|h| h.0),
                _ => None,
            };
            let hovered = s.under.map(|i| data.id[i]);
            if hovered != s.told {
                s.told = hovered;
                out.push(events::boxed(id, hovered, false));
            }
            let mut at = camera.places(spec, data);
            // The floors' names: at their corner to the left and in front.
            at.extend(s.floors.iter().map(|f| {
                let p = [f[0], f[4] + f[5], f[1] + f[3]].map(f64::from);
                let place = camera.on_screen(camera.at(p, p));
                (place.unwrap_or_default(), place.is_some())
            }));
            let places = events::places(id, &at);
            if places != s.places {
                out.push(places.clone());
                s.places = places;
            }
        }
        let hot = s.under.or_else(|| {
            let wanted = spec.selected?;
            data.id.iter().position(|i| *i == wanted)
        });
        let draw = draw_of(
            spec,
            &fit,
            &camera,
            &s.floors,
            now.theme,
            now.dpr,
            // Held dashes lie the same each time.
            if spec.moving { seconds } else { 0.0 },
            hot.and_then(|i| u32::try_from(i).ok()),
        );
        Some((draw, out))
    }

    /// The content of frame `id`.
    pub fn data(&self, id: u32) -> Option<&BoxData> {
        self.scenes.get(&id)?.data.as_ref()
    }

    /// Whether frame `id` changes by itself: dashes run.
    pub fn runs(&self, id: u32) -> bool {
        self.scenes.get(&id).is_some_and(|s| {
            s.spec.as_ref().is_some_and(|p| p.moving)
                && s.data
                    .as_ref()
                    .is_some_and(|d| d.ribbons.iter().any(|r| r.speed != 0.0))
        })
    }

    /// The event of a press at (x, y) CSS px on what frame `id` showed last; None before that.
    pub fn press(&self, id: u32, x: f64, y: f64) -> Option<String> {
        let s = self.scenes.get(&id)?;
        let box_id = s.camera?.pick(s.data.as_ref()?, DVec2::new(x, y));
        Some(events::boxed(id, box_id, true))
    }
}
