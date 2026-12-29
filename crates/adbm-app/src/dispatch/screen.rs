//! 截图 / 投屏 / scrcpy 投屏 / 录屏 / 压测 / UI 层级 / 报告 分组。

use super::{Args, R};
use crate::host;
use crate::state::App;
use adbm_core::adb::{report, screen};
use adbm_core::paths;
use adbm_core::runner::RunOpts;
use serde_json::{json, Value};
use std::sync::Arc;

fn v<T: serde::Serialize>(x: T) -> Value {
    serde_json::to_value(x).unwrap_or(Value::Null)
}

pub fn handle(app: &Arc<App>, ch: &str, a: &Args) -> Option<R> {
    let mut known = true;
    let r: R = (|| -> R {
    match ch {
        // ---------------------------------------------------------- 截图
        "screen:capture" => host::capture_to_shot(app, &a.s(0)),
        "screen:openFolder" => {
            let dir = host::shot_dir(app);
            let _ = host::open_path(&dir.display().to_string());
            Ok(json!(dir.display().to_string()))
        }
        "screen:listShots" => host::list_shots(app),
        "screen:deleteShot" => host::delete_shot(app, &a.s(0)).map(|p| json!(p)),

        // ---------------------------------------------------------- 投屏
        "mirror:size" => {
            let (w, h) = screen::screen_size(&app.adb, &a.s(0));
            Ok(json!({"w": w, "h": h}))
        }
        "mirror:frame" => {
            let dir = paths::mirror_dir();
            let _ = std::fs::create_dir_all(&dir);
            screen::mirror_frame_file(&app.adb, &a.s(0), &dir.display().to_string()).map(v)
        }
        "mirror:tap" => Ok(v(screen::input_tap(&app.adb, &a.s(0), a.n(1), a.n(2)))),
        "mirror:swipe" => {
            let p = a.obj(1);
            let get = |k: &str| p.get(k).map(|x| x.as_f64().unwrap_or(0.0)).unwrap_or(0.0);
            Ok(v(screen::input_swipe(
                &app.adb,
                &a.s(0),
                get("x1"),
                get("y1"),
                get("x2"),
                get("y2"),
                get("ms"),
            )))
        }
        "mirror:key" => screen::input_key(&app.adb, &a.s(0), &a.s(1)).map(v),
        "mirror:text" => Ok(v(screen::input_text(&app.adb, &a.s(0), &a.s(1)))),

        // ---------------------------------------------------------- 录屏
        "rec:start" => {
            let opts = a.obj(1);
            let time_limit = opts.get("timeLimit").map(|x| x.as_i64().unwrap_or(0)).unwrap_or(0);
            let bitrate = opts.get("bitrate").map(|x| x.as_i64().unwrap_or(0)).unwrap_or(0);
            let size = opts.get("size").and_then(|x| x.as_str()).unwrap_or("").to_string();
            screen::record_start(&app.adb, &a.s(0), time_limit, bitrate, &size).map(v)
        }
        "rec:status" => Ok(v(screen::record_status(&a.s(0)))),
        "rec:stop" => {
            let serial = a.s(0);
            let r = screen::record_stop(&app.adb, &serial)?;
            let dir = paths::downloads_dir().join("ADB手机管家-录屏");
            let _ = std::fs::create_dir_all(&dir);
            let stamp: String = chrono::Local::now().format("%Y%m%d%H%M%S").to_string();
            let name = format!("录屏-{}.mp4", stamp);
            let local = dir.join(&name);
            let args: Vec<String> = vec![
                "-s".into(),
                serial.clone(),
                "pull".into(),
                r.remote.clone(),
                local.display().to_string(),
            ];
            let pull = app.adb.run(&args, RunOpts::t(300_000));
            let _ = app.adb.shell(&serial, &format!("rm -f {}", r.remote), RunOpts::t(10_000).quiet());
            if !pull.ok {
                let msg = if pull.stderr.trim().is_empty() { "设备上没有文件".to_string() } else { pull.stderr.trim().to_string() };
                return Err(format!("拉回录屏失败：{}", msg));
            }
            let size = std::fs::metadata(&local).map(|m| m.len()).unwrap_or(0);
            Ok(json!({
                "remote": r.remote, "secs": r.secs, "finished": r.finished,
                "local": local.display().to_string(),
                "dir": dir.display().to_string(),
                "size": size, "name": name
            }))
        }

        // ---------------------------------------------------------- Monkey
        "test:monkey" => {
            let opts = a.obj(1);
            let pkg = opts.get("pkg").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let events = opts.get("events").map(|x| x.as_i64().unwrap_or(0)).unwrap_or(0);
            let throttle = opts.get("throttle").map(|x| x.as_i64().unwrap_or(0)).unwrap_or(0);
            let seed = opts.get("seed").map(|x| x.as_i64().unwrap_or(0)).unwrap_or(0);
            let out = screen::monkey_run(&app.adb, &a.s(0), &pkg, events, seed, throttle);
            let dir = paths::downloads_dir().join("ADB手机管家-压测");
            let _ = std::fs::create_dir_all(&dir);
            let stamp: String = chrono::Local::now().format("%Y%m%d%H%M%S").to_string();
            let file = dir.join(format!("monkey-{}.log", stamp));
            std::fs::write(&file, out.text.as_bytes()).ok();
            let mut val = v(out);
            if let Some(obj) = val.as_object_mut() {
                obj.insert("logPath".into(), json!(file.display().to_string()));
                obj.insert("dir".into(), json!(dir.display().to_string()));
            }
            Ok(val)
        }
        "test:monkeyStop" => {
            let r = app.adb.shell(
                &a.s(0),
                "pkill -f \"monkey\" 2>/dev/null; pkill -f \"com.android.commands.monkey\" 2>/dev/null; true",
                RunOpts::t(10_000),
            );
            Ok(json!({"ok": r.ok}))
        }

        // ---------------------------------------------------------- UI 层级
        "ui:dump" => adbm_core::adb::misc::ui_dump(&app.adb, &a.s(0)).map(v),

        // ---------------------------------------------------------- 报告
        "report:html" => {
            let rep = report::full_report(&app.adb, &a.s(0));
            let dir = paths::downloads_dir().join("ADB手机管家-报告");
            let _ = std::fs::create_dir_all(&dir);
            let safe: String = rep
                .stamp
                .chars()
                .map(|c| if c == ':' || c == '/' || c == ' ' { '-' } else { c })
                .collect();
            let file = dir.join(format!("测试报告-{}.html", safe));
            std::fs::write(&file, rep.html.as_bytes()).map_err(|e| format!("写报告失败：{}", e))?;
            Ok(json!({"path": file.display().to_string(), "dir": dir.display().to_string()}))
        }
        "report:csv" => {
            let csv = report::app_csv(&app.adb, &a.s(0));
            let dir = paths::downloads_dir().join("ADB手机管家-报告");
            let _ = std::fs::create_dir_all(&dir);
            let day: String = chrono::Local::now().format("%Y-%m-%d").to_string();
            let file = dir.join(format!("应用清单-{}.csv", day));
            let body = format!("\u{feff}{}", csv.csv);
            std::fs::write(&file, body.as_bytes()).map_err(|e| format!("写 CSV 失败：{}", e))?;
            Ok(json!({"path": file.display().to_string(), "dir": dir.display().to_string(), "count": csv.count}))
        }

        _ => { known = false; return Err(String::new()) }
    }
    })();
    if !known { return None }
    Some(r)
}
