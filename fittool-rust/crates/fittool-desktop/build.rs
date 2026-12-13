fn main() {
    #[cfg(target_os = "windows")]
    {
        let mut res = winres::WindowsResource::new();
        for rel in [
            "../../../fittool-rewrite/build/icon.ico",
            "../../../fittool-rewrite/public/icon.ico",
        ] {
            let p = std::path::Path::new(rel);
            if p.exists() {
                res.set_icon(rel);
                break;
            }
        }
        res.set("ProductName", "FitTool");
        res.set("FileDescription", "FitTool Rust 桌面版（轨迹生成 · Keep · 咕咚）");
        let _ = res.compile();
    }
}
