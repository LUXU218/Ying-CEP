fn main() {
    slint_build::compile_with_config(
        "ui/installer.slint",
        slint_build::CompilerConfiguration::new()
            .with_style("fluent-light".into())
            .embed_resources(slint_build::EmbedResourcesKind::EmbedFiles),
    )
    .expect("无法编译安装程序 Slint 界面");
}
