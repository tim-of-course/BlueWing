fn main() {
    tauri_build::build();
    // Make Tauri's resource.lib available to the Windows library test harness.
    if std::env::var("TARGET").unwrap().ends_with("windows-msvc") {
        println!(
            "cargo:rustc-link-search=native={}",
            std::env::var("OUT_DIR").unwrap()
        );
    }
}
