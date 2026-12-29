//! 模拟器（AVD）/ SDK 组件 / scrcpy 分组。

use super::{Args, R};
use crate::host;
use crate::state::App;
use adbm_core::adb::residue;
use adbm_core::scrcpy;
use adbm_core::sdk_repo;
use adbm_core::{emulator, paths};
use serde_json::{json, Value};
use std::sync::Arc;

fn v<T: serde::Serialize>(x: T) -> Value {
    serde_json::to_value(x).unwrap_or(Value::Null)
}

fn settings_obj(app: &Arc<App>) -> serde_json::Map<String, Value> {
    app.store.settings()
}

pub fn handle(app: &Arc<App>, ch: &str, a: &Args) -> Option<R> {
    let mut known = true;
    let r: R = (|| -> R {
    match ch {
        // ---------------------------------------------------------- 模拟器
        "emu:info" => Ok(v(emulator::info(&app.store))),
        "emu:pickSdk" => {
            let cur = emulator::sdk_path(&app.store);
            match host::pick_dir("选择 Android SDK 根目录", Some(&cur)) {
                Some(p) => {
                    let info = emulator::set_sdk_path(&app.store, &p.display().to_string())?;
                    let mut out = v(info);
                    if let Some(o) = out.as_object_mut() {
                        o.insert("canceled".into(), json!(false));
                    }
                    Ok(out)
                }
                None => Ok(json!({"canceled": true})),
            }
        }
        "emu:setSdk" => emulator::set_sdk_path(&app.store, &a.s(0)).map(v),
        "emu:list" => Ok(v(emulator::list(&app.adb, &app.store))),
        "emu:detail" => emulator::detail(&app.adb, &a.s(0)).map(v),
        "emu:start" => {
            let opts = a.obj(1);
            let headless = opts.get("headless").and_then(|x| x.as_bool()).unwrap_or(false);
            let cold = opts.get("cold").and_then(|x| x.as_bool()).unwrap_or(false);
            let wipe = opts.get("wipe").and_then(|x| x.as_bool()).unwrap_or(false);
            emulator::start(&app.store, &a.s(0), headless, cold, wipe).map(v)
        }
        "emu:stop" => emulator::stop(&app.adb, &a.s(0)).map(v),
        "emu:remove" => emulator::remove(&app.adb, &a.s(0)),
        "emu:saveConfig" => emulator::save_config(&app.adb, &a.s(0), &a.obj(1)).map(v),
        "emu:reveal" => {
            let d = emulator::detail(&app.adb, &a.s(0))?;
            if !d.avd.conf_path.is_empty() {
                host::show_item(&d.avd.conf_path);
            } else {
                host::open_path(&d.avd.dir);
            }
            Ok(json!({"dir": d.avd.dir}))
        }
        "emu:devices" => Ok(v(emulator::devices())),
        "emu:images" => Ok(v(emulator::system_images(&app.store))),
        "emu:create" => emulator::create_avd(&app.store, &a.obj(0)).map(v),
        "emu:openSdk" => {
            let sdk = emulator::sdk_path(&app.store);
            if sdk.is_empty() {
                return Err("还没选择 Android SDK 根目录".into());
            }
            host::open_path(&sdk);
            Ok(json!(sdk))
        }

        // ---------------------------------------------------------- 残留清理
        "emu:residue:probe" => residue::probe(&app.adb, &a.s(0)).map(v),
        "emu:residue:close" => residue::close(&app.adb, &a.s(0)),
        "emu:residue:disconnect" => residue::disconnect(&app.adb, &a.s(0)),
        "emu:residue:forceKill" => residue::force_kill(&app.adb, &a.s(0)),
        "emu:residue:dupProbe" => residue::probe_duplicate(&app.adb, &a.s(0)).map(v),
        "emu:residue:dupDisconnect" => residue::disconnect_duplicate(&app.adb, &a.s(0)),

        // ---------------------------------------------------------- SDK 组件
        "sdk:catalog" => {
            let sdk = emulator::sdk_path(&app.store);
            if sdk.is_empty() {
                return Err("还没选择 Android SDK 根目录".into());
            }
            let opts = a.obj(0);
            let force = opts.get("force").and_then(|x| x.as_bool()).unwrap_or(false);
            let preview = opts.get("preview").and_then(|x| x.as_bool()).unwrap_or(false);
            sdk_repo::catalog(&sdk, force, preview).map(v)
        }
        "sdk:install" => {
            let sdk = emulator::sdk_path(&app.store);
            if sdk.is_empty() {
                return Err("还没选择 Android SDK 根目录".into());
            }
            sdk_repo::install(&a.s(0), &sdk).map(v)
        }
        "sdk:cancel" => Ok(json!(sdk_repo::cancel())),

        // ---------------------------------------------------------- scrcpy
        "scrcpy:info" => {
            let st = settings_obj(app);
            let info = scrcpy::resolve(&app.adb, &st);
            let mut out = v(info);
            if let Some(o) = out.as_object_mut() {
                o.insert("opts".into(), v(scrcpy::opts_from(&st)));
                o.insert("rootDir".into(), json!(scrcpy::root_dir().display().to_string()));
                o.insert("running".into(), running_json());
            }
            Ok(out)
        }
        "scrcpy:pick" => match host::pick_file("选择 scrcpy.exe", &["exe"]) {
            Some(p) => {
                app.store.set_setting("scrcpyPath", json!(p.display().to_string()));
                Ok(json!({"canceled": false, "info": v(scrcpy::resolve(&app.adb, &settings_obj(app)))}))
            }
            None => Ok(json!({"canceled": true})),
        },
        "scrcpy:resetPath" => {
            app.store.set_setting("scrcpyPath", json!(""));
            Ok(v(scrcpy::resolve(&app.adb, &settings_obj(app))))
        }
        "scrcpy:openDir" => {
            let st = settings_obj(app);
            let info = scrcpy::resolve(&app.adb, &st);
            let dir = if info.dir.is_empty() { scrcpy::root_dir().display().to_string() } else { info.dir.clone() };
            let _ = std::fs::create_dir_all(&dir);
            host::open_path(&dir);
            Ok(json!(dir))
        }
        "scrcpy:download" => scrcpy::download(&settings_obj(app)).map(v),
        "scrcpy:cancel" => Ok(json!({"canceled": scrcpy::cancel()})),
        "scrcpy:remove" => {
            let st = settings_obj(app);
            Ok(v(scrcpy::remove_downloaded(&app.adb, &st)))
        }
        "scrcpy:saveOpts" => {
            let patch = a.obj(0);
            let fields = [
                "maxSize", "maxFps", "bitRate", "noAudio", "fullscreen", "alwaysOnTop", "record",
                "turnScreenOff", "useOwnAdb", "mirror",
            ];
            for (k, val) in patch.iter() {
                if fields.contains(&k.as_str()) {
                    app.store.set_setting(&format!("scrcpy_{}", k), val.clone());
                }
            }
            Ok(v(scrcpy::opts_from(&settings_obj(app))))
        }
        "mirror:scrcpyLaunch" => {
            let st = settings_obj(app);
            let mut cfg = scrcpy::opts_from(&st);
            let patch = a.obj(1);
            if let Some(ms) = patch.get("maxSize").and_then(|x| x.as_i64()) {
                cfg.max_size = ms;
            }
            let out = scrcpy::launch(&app.adb, &a.s(0), &cfg, &st)?;
            Ok(v(out))
        }
        "scrcpy:stop" => Ok(json!({"stopped": scrcpy::stop()})),
        "scrcpy:running" => Ok(running_json()),

        "scrcpy:embed" => {
            let Some(run) = scrcpy::running() else {
                return Ok(json!({"embedded": false}));
            };
            let Some(w) = app.main_window() else {
                return Ok(json!({"embedded": false}));
            };
            #[cfg(windows)]
            {
                let parent = match w.hwnd() {
                    Ok(h) => h.0 as i64,
                    Err(_) => return Ok(json!({"embedded": false})),
                };
                let payload = a.obj(0);
                let rect = payload.get("rect").and_then(|x| x.as_object()).cloned().unwrap_or_default();
                let g = |k: &str, dv: f64| rect.get(k).and_then(|x| x.as_f64()).unwrap_or(dv);
                let (x, y, ww, hh) = (g("x", 0.0), g("y", 0.0), g("w", 800.0), g("h", 600.0));
                let ok = crate::embed::attach(app, run.0, parent, x.round() as i32, y.round() as i32, ww.round() as i32, hh.round() as i32);
                Ok(json!({"embedded": ok, "parent": parent, "pid": run.0}))
            }
            #[cfg(not(windows))]
            {
                Ok(json!({"embedded": false}))
            }
        }
        "scrcpy:embedRect" => {
            let rect = a.obj(0);
            if rect.is_empty() {
                return Ok(json!({"ok": false}));
            }
            let g = |k: &str, dv: f64| rect.get(k).and_then(|x| x.as_f64()).unwrap_or(dv);
            let ok = crate::embed::move_rect(
                app,
                g("x", 0.0).round() as i32,
                g("y", 0.0).round() as i32,
                g("w", 800.0).round() as i32,
                g("h", 600.0).round() as i32,
            );
            Ok(json!({"ok": ok}))
        }
        "scrcpy:embedShow" => Ok(json!({"ok": crate::embed::show(app)})),
        "scrcpy:embedHide" => Ok(json!({"ok": crate::embed::hide(app)})),

        _ => { known = false; return Err(String::new()) }
    }
    })();
    if !known { return None }
    Some(r)
}

fn running_json() -> Value {
    match scrcpy::running() {
        Some((pid, serial, path, args)) => json!({"pid": pid, "serial": serial, "path": path, "args": args}),
        None => Value::Null,
    }
}

pub fn _paths_hint() -> String {
    paths::app_data_dir().display().to_string()
}
