use std::path::Path;

fn main() {
    println!("cargo:rerun-if-env-changed=NATIVEP2P_LINK_MANIFEST");
    let manifest = std::env::var("NATIVEP2P_LINK_MANIFEST")
        .expect("Build p2p_desktop_sdk and set NATIVEP2P_LINK_MANIFEST to nativep2p-Release.txt");
    println!("cargo:rerun-if-changed={manifest}");
    let target = std::env::var("CARGO_CFG_TARGET_OS").unwrap();
    for entry in std::fs::read_to_string(manifest).unwrap().lines() {
        let path = Path::new(entry);
        assert!(path.is_file(), "Missing NativeP2P library: {entry}");
        println!("cargo:rerun-if-changed={entry}");
        println!(
            "cargo:rustc-link-search=native={}",
            path.parent().unwrap().display()
        );
        let stem = path.file_stem().unwrap().to_str().unwrap();
        let name = if target == "windows" {
            stem
        } else {
            stem.strip_prefix("lib").unwrap()
        };
        let kind = if entry.ends_with(".a") || entry.ends_with(".lib") {
            "static"
        } else {
            "dylib"
        };
        println!("cargo:rustc-link-lib={kind}={name}");
    }
    let system: &[&str] = match target.as_str() {
        "windows" => &[
            "ws2_32", "iphlpapi", "crypt32", "advapi32", "user32", "gdi32", "bcrypt",
        ],
        "macos" => &["c++", "framework=Security", "framework=CoreFoundation"],
        "linux" => &["stdc++", "dl", "pthread"],
        _ => panic!("Unsupported desktop target {target}"),
    };
    for name in system {
        println!("cargo:rustc-link-lib={name}");
    }
}
