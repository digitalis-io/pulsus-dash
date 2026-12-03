//! #613: the renderers of one device share one pipeline set (`RendererPipelines`), so a page of
//! frames compiles each pipeline once, not once per frame; a renderer on the shared set draws
//! exactly what a renderer with its own draws, on both tiers.
mod common;

use std::sync::Arc;

use common::*;
use dash_gpu::Tier;
use dash_marks::line::{Renderer, RendererOptions, RendererPipelines};
use dash_scene::{Band, Camera, PlotCamera, Range64, Size64, Theme, Viewport, VisSpec, build};
use pulsus_synth::{GALLERY_WINDOW, GalleryLine, gallery_line};

const FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8Unorm;

fn viewport(line: GalleryLine) -> Viewport {
    let (chunk, spec) = gallery_line(line, GALLERY_WINDOW);
    let spec = VisSpec::Line(spec);
    Viewport {
        id: 0,
        frame_id: None,
        css: Size64 { w: 640.0, h: 240.0 },
        dpr: 1.0,
        theme: Theme::Dark,
        camera: Camera::Plot2D(PlotCamera::idle(Range64::from(GALLERY_WINDOW), &spec)),
        spec,
        data: Some(Arc::new(chunk)),
        band: Band::Measure,
        events: Arc::from([]),
        selection: Default::default(),
        fit: None,
        fade: None,
        stacked: None,
        view: Default::default(),
    }
}

#[test]
fn renderers_of_one_set_share_its_pipelines() {
    for tier in [Tier::T1, Tier::T2] {
        let ctx = ctx(tier);
        let set = RendererPipelines::new(&ctx, FORMAT);
        assert_eq!(set.format(), FORMAT);
        let a = Renderer::with_pipelines(&ctx, &set, RendererOptions::default());
        let b = Renderer::with_pipelines(&ctx, &set, RendererOptions::default());
        let own = Renderer::new(&ctx, FORMAT, RendererOptions::default());
        assert!(
            a.shares_pipelines_with(&b),
            "{tier:?}: one set, one pipeline each"
        );
        assert!(
            !a.shares_pipelines_with(&own),
            "{tier:?}: its own set is another"
        );
    }
}

#[test]
fn a_shared_set_draws_what_an_own_set_draws() {
    for tier in [Tier::T1, Tier::T2] {
        let ctx = ctx(tier);
        let set = RendererPipelines::new(&ctx, FORMAT);
        for line in [GalleryLine::Line1, GalleryLine::Line50] {
            let list = build(&viewport(line)).0;
            // The second renderer of the set: the first has used every pipeline already.
            let mut first = Renderer::with_pipelines(&ctx, &set, RendererOptions::default());
            let _ = render(&ctx, &mut first, &list);
            let mut shared = Renderer::with_pipelines(&ctx, &set, RendererOptions::default());
            let mut own = Renderer::new(&ctx, FORMAT, RendererOptions::default());
            let (a, _) = render(&ctx, &mut shared, &list);
            let (b, _) = render(&ctx, &mut own, &list);
            assert!(
                a == b,
                "{tier:?} {line:?}: the shared set drew another image"
            );
        }
    }
}
