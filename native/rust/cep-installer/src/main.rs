#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

use std::env;
use std::path::PathBuf;
use std::process::ExitCode;

mod catalog;
mod controller;
mod downloader;
mod env_check;
mod mam2;
mod migration;
mod operations;
mod package;
mod paths;
#[cfg(windows)]
mod registry;
mod render;
mod storage;
mod validator;
mod win_ui;

#[cfg(test)]
mod tests;

#[cfg(test)]
mod maintenance_tests;

slint::include_modules!();

fn main() -> ExitCode {
    match dispatch_args(&env::args().skip(1).collect::<Vec<_>>()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("{err}");
            ExitCode::FAILURE
        }
    }
}

fn print_json(value: &impl serde::Serialize) -> Result<(), String> {
    println!("{}", serde_json::to_string_pretty(value).map_err(|e| e.to_string())?);
    Ok(())
}

fn dispatch_args(args: &[String]) -> Result<(), String> {
    let flag = |name: &str| args.iter().any(|arg| arg == name);
    let value = |name: &str| args.windows(2).find(|w| w[0] == name).map(|w| w[1].as_str());
    let path = |name| value(name).map(PathBuf::from);
    let config_file = path("--config-file").unwrap_or_else(paths::default_config_file);
    let cep_dir = path("--cep-dir").unwrap_or_else(paths::default_cep_extension_dir);
    let config = || paths::load_install_paths(&config_file)?
        .ok_or_else(|| format!("找不到现有路径配置：{}", config_file.display()));
    let catalog = || {
        let source = downloader::resolve_catalog(value("--catalog"), path("--offline-dir").as_deref())?;
        if value("--catalog").is_none() && source.2.is_none()
            && let Some(installed) = mam2::installed_catalog(&cep_dir, &config_file)? {
            return Ok(installed);
        }
        Ok::<_, String>(source)
    };
    let skip_registry = flag("--skip-registry");
    let skip_ae = flag("--skip-ae-check");

    if flag("--inspect-json") {
        let env = env_check::run_environment_check("14.44.35211.00");
        let cfg = paths::load_install_paths(&config_file)?;
        let data = cfg.as_ref().map_or(&env.recommended_data_root, |c| &c.data_root);
        let effective = paths::InstallPathsConfig::current(&config_file, &cep_dir, data.as_ref())?;
        let mut payload = serde_json::json!({
            "environment": env, "configFile": config_file, "cepDir": cep_dir,
            "effectivePaths": effective,
            "existingConfig": cfg, "installedPackageIds": paths::installed_package_ids(data.as_ref(), &cep_dir),
        });
        #[cfg(windows)]
        { payload["environment"]["playerDebugMode"] = serde_json::json!(registry::player_debug_modes()); }
        return print_json(&payload);
    }

    if let Some(target) = value("--validate-path") {
        let bytes = |key, default: u64| {
            let mb = value(key).map(str::parse::<u64>).transpose()
                .map_err(|_| format!("{key} 需要非负整数"))?.unwrap_or(default);
            mb.checked_mul(1024 * 1024).ok_or_else(|| format!("{key} 数值过大"))
        };
        let result = validator::check_target(target, &cep_dir,
            bytes("--required-mb", 1024)?, bytes("--cep-required-mb", 200)?);
        print_json(&result)?;
        return result.ensure_valid();
    }

    if flag("--cli-install") {
        let data_root = path("--data-root").ok_or("使用 --cli-install 时必须提供 --data-root <路径>")?;
        let (catalog, _, source) = catalog()?;
        let selected_package_ids = value("--packs").unwrap_or_default().split(',')
            .map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned).collect();
        let req = operations::InstallRequest {
            catalog, selected_package_ids, data_root, cep_dir, config_file, skip_registry,
            enable_cuda: flag("--cuda"), include_required: !flag("--no-required"),
            offline_sources: source.into_iter().collect(), keep_archives: flag("--keep-archives"),
            skip_vc_redist: flag("--skip-vc"), skip_ae_running_check: skip_ae,
        };
        return print_json(&operations::execute_install(&req, &Default::default(), |_| {})?);
    }

    if flag("--cli-migrate") {
        let dest = path("--to").ok_or("使用 --cli-migrate 时必须提供 --to <新路径>")?;
        let current = config()?;
        let version = (!skip_registry).then(|| catalog::InstallerCatalog::builtin_default().version);
        let out = if flag("--models-only") {
            migration::migrate_selected(&current, &dest, &cep_dir, &config_file, true, flag("--remove-old"),
                skip_ae && skip_registry, version.as_deref(), &Default::default(), |_| {})?
        } else {
            operations::migrate_data_root(&current, &dest, &cep_dir, &config_file, flag("--remove-old"),
                skip_ae && skip_registry, version.as_deref(), &Default::default(), |_| {})?
        };
        if let Some(err) = &out.registration_error {
            return Err(format!("已切换数据目录，更新 Windows 安装信息失败：{err}"));
        }
        return print_json(&out);
    }
    if flag("--cli-clear-cache") { return print_json(&operations::clear_cache(&config()?)?); }
    if flag("--cli-uninstall-pack") {
        let id = value("--pack").ok_or("使用 --cli-uninstall-pack 时必须提供 --pack <包ID>")?;
        return print_json(&operations::uninstall_package(
            config()?.managed_model_root()?, &cep_dir, &config_file, id, &catalog()?.0, flag("--prune-orphans"),
        )?);
    }
    if flag("--cli-uninstall") {
        return print_json(&operations::uninstall_all(
            &cep_dir, &config_file, flag("--delete-models"), flag("--delete-user-data"), skip_registry, skip_ae,
        )?);
    }
    if flag("--cli-verify") {
        let out = operations::verify_installation(&config()?, &cep_dir, &catalog()?.0);
        print_json(&out)?;
        return if out.ok { Ok(()) } else { Err("完整性体检未通过".into()) };
    }
    if flag("--help") || flag("-h") {
        println!(
            "AeLocalizerSetup.exe — AeLocalizer · 映 图形安装与模型管理器\n\
             图形模式：AeLocalizerSetup.exe [--models | --manage | --uninstall] [--catalog <路径|URL>] [--offline-dir <目录>]\n\
             自动化验收模式：--inspect-json | --validate-path <目录> | --cli-install | --cli-migrate | --cli-clear-cache | --cli-uninstall-pack | --cli-verify | --cli-uninstall"
        );
        return Ok(());
    }

    controller::run_gui(flag("--uninstall"), flag("--manage"), value("--ae-version"), catalog(), config_file, cep_dir)
}
