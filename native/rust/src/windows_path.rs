//! 把 Windows 规范路径还原成可写入配置和登录命令的盘符或 UNC 路径。
pub(crate) fn ordinary_path(path: &str) -> std::borrow::Cow<'_, str> {
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}").into()
    } else {
        path.strip_prefix(r"\\?\").unwrap_or(path).into()
    }
}
