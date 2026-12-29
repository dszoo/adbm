//! 应用 / 文件 / 传输 / 本机文件 分组。

use super::{Args, R};
use crate::host;
use crate::state::App;
use adbm_core::adb::{apps, files};
use adbm_core::appmeta;
use adbm_core::{paths, transfer};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

fn v<T: serde::Serialize>(x: T) -> Value {
    serde_json::to_value(x).unwrap_or(Value::Null)
}

pub fn handle(app: &Arc<App>, ch: &str, a: &Args) -> Option<R> {
    let mut known = true;
    let r: R = (|| -> R {
    match ch {
        // ---------------------------------------------------------- 应用
        "apps:list" => Ok(v(apps::list_apps_fast(&app.adb, &a.s(0)))),
        "apps:meta" => Ok(v(apps::apps_meta(&app.adb, &a.s(0)))),
        "apps:detail" => apps::app_detail(&app.adb, &a.s(0), &a.s(1)).map(v),
        "apps:action" => apps::app_action(&app.adb, &a.s(0), &a.s(1), &a.s(2)).map(v),
        "apps:export" => {
            let dir = paths::downloads_dir().join("ADB手机管家-APK");
            std::fs::create_dir_all(&dir).ok();
            let saved = apps::export_apk(&app.adb, &a.s(0), &a.s(1), Some(&dir.display().to_string()))?;
            Ok(json!({"saved": saved, "dir": dir.display().to_string()}))
        }
        "apps:install" => {
            let serial = a.s(0);
            let list = a.strings(1);
            let opts = a.obj(2);
            let total = opts.get("total").map(|x| x.as_u64().unwrap_or(0) as u32).unwrap_or(0);
            let index = opts.get("index").map(|x| x.as_u64().unwrap_or(0) as u32).unwrap_or(0);
            let split = opts.get("split").and_then(|x| x.as_bool()).unwrap_or(false);
            let a2 = app.clone();
            let res = apps::install_apk(&app.adb, &serial, &list, split, total, index, &move |p| {
                a2.emit("app:apkInstallProgress", &p);
            });
            Ok(v(res))
        }
        "apps:pickAndInstall" => {
            let picked = host::pick_files("选择要安装的应用包", &["apk", "apks", "xapk"]);
            if picked.is_empty() {
                return Ok(json!({"canceled": true}));
            }
            let list: Vec<String> = picked.iter().map(|p| p.display().to_string()).collect();
            let serial = a.s(0);
            let a2 = app.clone();
            let n = list.len() as u32;
            let res = apps::install_apk(&app.adb, &serial, &list, false, n, 0, &move |p| {
                a2.emit("app:apkInstallProgress", &p);
            });
            Ok(json!({"canceled": false, "results": res}))
        }
        "apps:names" => {
            let serial = a.s(0);
            let pkg = a.s(1);
            let vc = a.s(2);
            let a2 = app.clone();
            let pkg2 = pkg.clone();
            let out = appmeta::resolve(&app.adb, &serial, &pkg, &vc, &move |phase, pct, detail| {
                a2.emit("appmeta:progress", json!({"pkg": pkg2, "phase": phase, "pct": pct, "detail": detail}));
            })?;
            Ok(v(out))
        }
        "apps:namesCache" => Ok(v(appmeta::names_cache())),
        "apps:namesClear" => Ok(json!(appmeta::clear_cache())),
        "apps:aaptInfo" => Ok(json!({"aapt": appmeta::get_aapt()})),

        // ---------------------------------------------------------- 远端文件
        "file:list" => files::list_dir(&app.adb, &a.s(0), &a.s(1)).map(v),
        "file:mkdir" => files::mkdir(&app.adb, &a.s(0), &a.s(1)).map(v),
        "file:rename" => files::rename(&app.adb, &a.s(0), &a.s(1), &a.s(2)).map(v),
        "file:delete" => Ok(v(files::delete(&app.adb, &a.s(0), &a.strings(1)))),
        "file:pull" => {
            let dir = {
                let d = a.s(2);
                if d.is_empty() { paths::downloads_dir().join("ADB手机管家-文件") } else { PathBuf::from(d) }
            };
            std::fs::create_dir_all(&dir).ok();
            files::pull_items(&app.adb, &a.s(0), &a.strings(1), &dir.display().to_string()).map(v)
        }
        "file:push" => files::push_files(&app.adb, &a.s(0), &a.strings(1), &a.s(2)).map(v),
        "file:du" => Ok(v(files::dir_size(&app.adb, &a.s(0), &a.s(1)))),
        "file:stat" => Ok(v(files::file_stat(&app.adb, &a.s(0), &a.s(1)))),
        "file:preview" => {
            let serial = a.s(0);
            let remote = a.s(1);
            if remote.to_lowercase().ends_with(".apk") {
                let tmp = paths::temp_dir().join(format!(
                    "adbtool-preview-{}.apk",
                    chrono::Local::now().timestamp_millis()
                ));
                let args: Vec<String> = vec![
                    "-s".into(),
                    serial.clone(),
                    "pull".into(),
                    remote.clone(),
                    tmp.display().to_string(),
                ];
                let r = app.adb.run(&args, adbm_core::runner::RunOpts::t(180_000));
                if !r.ok {
                    let msg = r.stderr.trim().to_string();
                    let _ = std::fs::remove_file(&tmp);
                    return Err(format!("APK 拉取失败：{}", msg));
                }
                let badging = appmeta::dump_badging(&tmp);
                let size = std::fs::metadata(&tmp).map(|m| m.len()).unwrap_or(0);
                let _ = std::fs::remove_file(&tmp);
                let name = remote.rsplit('/').next().unwrap_or(&remote).to_string();
                let short: String = badging.chars().take(20000).collect();
                Ok(json!({"kind": "apk", "name": name, "size": size, "badging": short}))
            } else {
                Ok(v(files::preview(&app.adb, &serial, &remote)))
            }
        }
        "file:pickUploads" => {
            let picked = host::pick_files("选择要上传到手机的本地文件", &[]);
            let files: Vec<String> = picked.iter().map(|p| p.display().to_string()).collect();
            Ok(json!({"canceled": files.is_empty(), "files": files}))
        }
        "file:pickDir" => match host::pick_dir("选择下载保存目录", None) {
            Some(d) => Ok(json!({"canceled": false, "dir": d.display().to_string()})),
            None => Ok(json!({"canceled": true})),
        },
        "file:openLocal" => {
            let err = host::open_path(&a.s(0));
            Ok(json!({"ok": err.is_empty(), "error": err}))
        }

        // ---------------------------------------------------------- 传输队列
        "xf:list" => Ok(v(transfer::list())),
        "xf:push" => {
            let serial = a.s(0);
            let locals = a.strings(1);
            let mut dir = a.s(2);
            if dir.is_empty() {
                dir = "/sdcard".into();
            }
            while dir.ends_with('/') {
                dir.pop();
            }
            let mut ids: Vec<i64> = Vec::new();
            for f in locals {
                let name = f.rsplit(['\\', '/']).next().unwrap_or(&f).to_string();
                let size = transfer::local_size(&f);
                let remote = format!("{}/{}", dir, name);
                ids.push(transfer::add("push", &serial, &f, &remote, &name, size));
            }
            Ok(json!({"ids": ids}))
        }
        "xf:pull" => {
            let serial = a.s(0);
            let items = a.arr(1);
            let dir = {
                let d = a.s(2);
                if d.is_empty() { paths::downloads_dir().join("ADB手机管家-文件") } else { PathBuf::from(d) }
            };
            std::fs::create_dir_all(&dir).ok();
            let mut ids: Vec<i64> = Vec::new();
            for it in items {
                let remote = it.get("remote").and_then(|x| x.as_str()).unwrap_or("").to_string();
                if remote.is_empty() {
                    continue;
                }
                let is_dir = it.get("dir").and_then(|x| x.as_bool()).unwrap_or(false);
                let mut size = it.get("size").and_then(|x| x.as_u64()).unwrap_or(0);
                if size == 0 && !is_dir {
                    size = files::file_stat(&app.adb, &serial, &remote).size;
                }
                let name = it
                    .get("name")
                    .and_then(|x| x.as_str())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| remote.rsplit('/').next().unwrap_or(&remote).to_string());
                ids.push(transfer::add("pull", &serial, &dir.display().to_string(), &remote, &name, size));
            }
            Ok(json!({"ids": ids, "dir": dir.display().to_string()}))
        }
        "xf:cancel" => Ok(json!(transfer::cancel(a.int(0)))),
        "xf:retry" => Ok(json!(transfer::retry(a.int(0)))),
        "xf:remove" => Ok(json!(transfer::remove_one(a.int(0)))),
        "xf:clearDone" => Ok(json!(transfer::clear_done())),
        "xf:clearAll" => Ok(json!(transfer::clear_all())),

        // ---------------------------------------------------------- 本机文件
        "lf:list" => {
            let dir = {
                let d = a.s(0);
                if d.is_empty() { paths::downloads_dir().display().to_string() } else { d }
            };
            files::local_list(&dir, true).map(v)
        }
        "lf:mkdir" => {
            let d = a.s(0);
            std::fs::create_dir_all(&d).map_err(|e| format!("建目录失败：{}", e))?;
            Ok(json!(true))
        }
        "lf:reveal" => Ok(json!(host::show_item(&a.s(0)))),
        "lf:open" => Ok(json!({"error": host::open_path(&a.s(0))})),
        "lf:thumb" => Ok(host::thumb(&a.s(0))),
        "lf:delete" => Ok(v(files::local_delete(&a.strings(0)))),

        _ => { known = false; return Err(String::new()) }
    }
    })();
    if !known { return None }
    Some(r)
}
