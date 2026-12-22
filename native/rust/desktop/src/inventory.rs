use std::sync::mpsc::{Receiver, TryRecvError};

use aelocalizer_core::inventory::{AeInstall, Inventory};
use aelocalizer_platform::{settings, updater};
use serde_json::{Value, json};

use crate::{Error, PluginSelection, Workbench, worker};

pub(super) enum PluginScan {
    Idle,
    Running(String, Receiver<Inventory>),
    // Startup has applied the result. The panel still expects one complete poll response.
    Applied,
}

impl Workbench {
    pub(super) fn current_version(&self) -> Option<String> {
        self.current_install().ok().map(|install| install.version.clone())
    }

    pub(super) fn current_install(&self) -> Result<&AeInstall, Error> {
        let find = |version: &str| self.installs.iter().find(|i| i.version == version);
        if let Some(version) = &self.version {
            return find(version).ok_or(Error::Input("未检测到 After Effects"));
        }
        settings::get(&self.root, "ae_version").and_then(|v| find(v.as_str()?))
            .or_else(|| find(&self.inventory.as_ref()?.ae_version)).or_else(|| self.installs.first())
            .ok_or(Error::Input("未检测到 After Effects"))
    }

    pub(super) fn state(&mut self) -> Value {
        let mut view = self.inventory_view(None);
        view["nameStats"] = Value::String(self.name_stats());
        view
    }

    pub(super) fn selected_counts(&self) -> (usize, usize) {
        self.inventory.iter().flat_map(|i| &i.groups).filter(|g| g.selected)
            .fold((0, 0), |(n, files), g| (n + 1, files + g.files.len()))
    }

    pub(super) fn inventory_view(&self, id: Option<&str>) -> Value {
        let inventory = self.inventory.as_ref();
        let (count, files) = self.selected_counts();
        let mut view = json!({
            "version": updater::APP_VERSION, "installs": self.installs,
            "aeVersion": self.current_version(), "scanned": inventory.is_some(),
            "pending": !matches!(self.plugin_scan, PluginScan::Idle),
            "fileCount": inventory.map_or(0, |i| i.scanned_files),
            "scanErrors": inventory.map_or(0, |i| i.errors),
            "selectedCount": count, "selectedFiles": files,
        });
        let groups = inventory.into_iter().flat_map(|i| &i.groups)
            .filter(|g| id.is_none_or(|id| g.id == id)).map(|g| json!({
                "id": g.id, "label": g.label, "vendor": g.vendor, "selected": g.selected,
                "fileCount": g.file_count(), "effects": g.effects_count(), "builtinAdobe": g.builtin_adobe(),
                "hasError": g.has_error(), "effect": g.channels.effect, "language": g.channels.language,
            }));
        view["groups"] = groups.collect();
        view
    }

    pub(super) fn set_version(&mut self, version: &str) -> Result<(), Error> {
        self.check_engine_version(version)?;
        self.install_for_version(version)?;
        if !settings::put(&self.root, "ae_version", json!(version)) {
            return Err(Error::Input("保存 AE 版本失败"));
        }
        if self.inventory.as_ref().is_some_and(|i| i.ae_version != version) {
            self.inventory = None;
            self.effect_scopes = None;
        }
        if matches!(&self.plugin_scan, PluginScan::Running(scanning, _) if scanning != version) {
            self.plugin_scan = PluginScan::Idle;
        }
        self.version = Some(version.into());
        self.translation.invalidate();
        Ok(())
    }

    fn install_for_version(&self, version: &str) -> Result<&AeInstall, Error> {
        self.installs.iter().find(|i| i.version == version)
            .filter(|_| !version.is_empty() && version.bytes().all(|b| b.is_ascii_digit()))
            .ok_or(Error::Input("未找到该 After Effects 版本"))
    }

    pub(super) fn scan(&mut self, version: &str) -> Result<(), Error> {
        self.check_engine_version(version)?;
        let inventory = Inventory::scan(self.install_for_version(version)?, self.include_common);
        self.plugin_scan = PluginScan::Idle;
        self.replace_inventory(inventory);
        self.reload_active_engine()
    }

    pub(super) fn start_plugin_scan(&mut self, version: &str) -> Result<Value, Error> {
        self.check_engine_version(version)?;
        if !matches!(&self.plugin_scan, PluginScan::Running(current, _) if current == version) {
            let install = self.install_for_version(version)?.clone();
            let common = self.include_common;
            let root = self.cep_host.as_ref().map(|_| self.root.clone());
            let reply = worker("aelocalizer-plugin-scan", move || match root {
                Some(root) => crate::cep_inventory::scan(&root, &install, common).0,
                None => Inventory::scan(&install, common),
            })?;
            self.plugin_scan = PluginScan::Running(version.into(), reply);
        }
        Ok(json!({}))
    }

    pub(super) fn scan_for_cep_start(&mut self) -> Result<(), Error> {
        let inventory = match &self.plugin_scan {
            PluginScan::Running(_, reply) => {
                let Ok(inventory) = reply.recv() else {
                    self.plugin_scan = PluginScan::Idle;
                    return Err(Error::Input("插件扫描已中断"));
                };
                self.plugin_scan = PluginScan::Applied;
                inventory
            }
            // The panel can consume the bind-time scan before the first
            // activation. The same install needs no second directory walk.
            PluginScan::Idle => {
                let install = self.current_install()?;
                if self.inventory.as_ref().is_some_and(|i| i.ae_version == install.version && i.ae_root == install.root) {
                    return Ok(());
                }
                crate::cep_inventory::scan(&self.root, install, self.include_common).0
            }
            PluginScan::Applied => return Ok(()),
        };
        self.replace_inventory(inventory);
        Ok(())
    }

    pub(super) fn poll_plugin_scan(&mut self) -> Result<Value, Error> {
        match &self.plugin_scan {
            PluginScan::Idle => return Ok(json!({ "pending": false })),
            PluginScan::Applied => self.plugin_scan = PluginScan::Idle,
            PluginScan::Running(_, reply) => {
                let result = reply.try_recv();
                if let Err(TryRecvError::Empty) = result {
                    return Ok(json!({ "pending": true }));
                }
                self.plugin_scan = PluginScan::Idle;
                let inventory = result.map_err(|_| Error::Input("插件扫描已中断"))?;
                self.check_engine_version(&inventory.ae_version)?;
                self.replace_inventory(inventory);
                self.reload_active_engine()?;
            }
        }
        Ok(self.inventory_view(None))
    }

    // Restore after scanning so selection edits made during the scan are preserved.
    fn replace_inventory(&mut self, mut inventory: Inventory) {
        self.restore_inventory_selection(&mut inventory);
        self.version = Some(inventory.ae_version.clone());
        self.inventory = Some(inventory);
        self.effect_scopes = None;
        self.translation.invalidate();
    }

    fn restore_inventory_selection(&self, inventory: &mut Inventory) {
        let selection = self.root.join(format!("selection-{}.json", inventory.ae_version));
        if self.cep_host.is_some() && !selection.exists() {
            for group in &mut inventory.groups {
                group.selected = true;
            }
            inventory.set_all_channels(true, true);
        } else {
            inventory.restore_selection(&selection);
        }
    }

    pub(super) fn apply_plugin_selection(&mut self, action: PluginSelection) -> Result<Option<String>, Error> {
        self.update_selection(|inventory| {
            match action {
                PluginSelection::Toggle { id } => {
                    let group = inventory.groups.iter_mut().find(|g| g.id == id)
                        .ok_or(Error::Input("未找到该插件组"))?;
                    group.selected = !group.selected;
                    return Ok(Some(id));
                }
                PluginSelection::SelectThirdParty => inventory.select_third_party(),
                PluginSelection::Clear => {
                    for group in &mut inventory.groups {
                        group.selected = false;
                    }
                }
            }
            Ok(None)
        })
    }

    pub(super) fn update_selection<T>(&mut self, update: impl FnOnce(&mut Inventory) -> Result<T, Error>)
        -> Result<T, Error>
    {
        let inventory = self.inventory.as_mut().ok_or(Error::Input("请先扫描插件"))?;
        let path = self.root.join(format!("selection-{}.json", inventory.ae_version));
        // Selection edits only touch three flags per group. Roll back those flags on a failed save.
        let before: Vec<_> = inventory.groups.iter().map(|g| (g.selected, g.channels)).collect();
        let result = update(inventory).and_then(|value| {
            inventory.save_selection(&path)?;
            Ok(value)
        });
        if result.is_err() {
            for (group, (selected, channels)) in inventory.groups.iter_mut().zip(before) {
                group.selected = selected;
                group.channels = channels;
            }
            return result;
        }
        self.effect_scopes = None;
        self.translation.invalidate();
        self.reload_active_engine()?;
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_keeps_an_already_polled_scan_for_the_same_install_only() {
        let root = tempfile::tempdir().unwrap();
        let install = AeInstall { version: "2025".into(), root: root.path().join("install") };
        let mut app = Workbench::with_installs(root.path().join("config"), vec![install], false);
        let mut scan = Inventory::scan(&app.installs[0], false);
        scan.scanned_files = 29;
        let (send, reply) = std::sync::mpsc::channel();
        app.plugin_scan = PluginScan::Running("2025".into(), reply);
        send.send(scan).unwrap();
        assert_eq!(app.poll_plugin_scan().unwrap()["fileCount"], 29);
        app.scan_for_cep_start().unwrap();
        assert_eq!(app.inventory.as_ref().unwrap().scanned_files, 29);
        app.installs[0].root = root.path().join("other");
        app.scan_for_cep_start().unwrap();
        assert_eq!(app.inventory.as_ref().unwrap().ae_root, app.installs[0].root);
        assert_eq!(app.inventory.as_ref().unwrap().scanned_files, 0);
    }

    #[test]
    fn startup_consumes_the_scan_but_leaves_one_complete_poll_response() {
        let root = tempfile::tempdir().unwrap();
        let install = AeInstall { version: "2024".into(), root: root.path().into() };
        let mut app = Workbench::with_installs(root.path().join("config"), vec![install], false);
        let mut scan = Inventory::scan(&app.installs[0], false);
        scan.scanned_files = 37;
        let (send, reply) = std::sync::mpsc::channel();
        app.plugin_scan = PluginScan::Running("2024".into(), reply);
        assert_eq!(app.poll_plugin_scan().unwrap(), json!({"pending": true}));
        send.send(scan).unwrap();
        app.scan_for_cep_start().unwrap();
        let response = app.poll_plugin_scan().unwrap();
        assert_eq!(response["fileCount"], 37);
        assert_eq!(response["scanned"], true);
        assert_eq!(response["pending"], false);
        assert_eq!(response["groups"], json!([]));
        assert_eq!(app.poll_plugin_scan().unwrap(), json!({"pending": false}));
    }
}
