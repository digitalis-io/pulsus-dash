//! #611: a panic is named before the engine traps. With `panic = "abort"` a panic ends in an
//! `unreachable` trap whose error event says nothing of why; this hook logs the panic's message
//! and location to the worker console and posts `{t: "panic", message}` to the main thread (from
//! the render worker or a pool worker alike), which names it as the reason of the trap that
//! follows (`engine.ts`). Installed once per memory by `engine_start`; every thread shares it.

use std::sync::Once;

use wasm_bindgen::JsCast;
use wasm_bindgen::JsValue;

static INSTALL: Once = Once::new();

/// Installs the hook (idempotent).
pub(crate) fn install() {
    INSTALL.call_once(|| {
        std::panic::set_hook(Box::new(|info| report(&info.to_string())));
    });
}

/// Logs `message` and posts it to the main thread; never panics itself.
fn report(message: &str) {
    web_sys::console::error_1(&format!("pulsus engine: panic: {message}").into());
    let global = js_sys::global();
    let msg = js_sys::Object::new();
    let _ = js_sys::Reflect::set(&msg, &"t".into(), &"panic".into());
    let _ = js_sys::Reflect::set(&msg, &"message".into(), &JsValue::from_str(message));
    if let Ok(post) = js_sys::Reflect::get(&global, &"postMessage".into())
        && let Ok(post) = post.dyn_into::<js_sys::Function>()
    {
        let _ = post.call1(&global, &msg);
    }
}
