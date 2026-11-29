#[test]
#[ignore]
fn zz_perf() {
    let repo = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let mut f = dash_text::native::load(&repo).unwrap_or_else(|e| panic!("{e}"));
    let t = std::time::Instant::now();
    for i in 0..1000 {
        let s = format!("{}.{} rps", i, i % 7);
        let _ = f.shape(&s, dash_text::Family::Mono, 11.0);
    }
    println!("ZZ shape 1000 distinct: {:?}", t.elapsed());
}
