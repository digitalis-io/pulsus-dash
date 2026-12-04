//! #611: a panic is reported before the engine traps. With `panic = "abort"` a panic ends in an
//! `unreachable` trap whose error event says nothing of why; this hook logs `pulsus engine: panic`
//! in the worker and posts `{t: "panic"}` to the main thread (from the render worker or a pool
//! worker alike), which treats it as the failure of that worker and names it `panic`. Only the
//! category leaves the hook (T05-013): the payload and location may hold labels, identifiers or
//! source paths, so a debug build alone logs them. Installed once per memory by `engine_start`;
//! every thread shares it.

use std::sync::Once;

use wasm_bindgen::JsCast;

static INSTALL: Once = Once::new();

/// Installs the hook (idempotent).
pub(crate) fn install() {
    INSTALL.call_once(|| {
        std::panic::set_hook(Box::new(|info| {
            if cfg!(debug_assertions) {
                web_sys::console::debug_1(&format!("pulsus engine: {info}").into());
            }
            report();
        }));
    });
}

/// Logs the category and posts it to the main thread; never panics itself.
fn report() {
    web_sys::console::error_1(&"pulsus engine: panic".into());
    let global = js_sys::global();
    let msg = js_sys::Object::new();
    let _ = js_sys::Reflect::set(&msg, &"t".into(), &"panic".into());
    if let Ok(post) = js_sys::Reflect::get(&global, &"postMessage".into())
        && let Ok(post) = post.dyn_into::<js_sys::Function>()
    {
        let _ = post.call1(&global, &msg);
    }
}
