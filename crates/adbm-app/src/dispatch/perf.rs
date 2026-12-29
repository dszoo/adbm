//! 性能 / 日志 / 终端 / 端口 / 存储 / 电池 / 开关 分组。

use super::{Args, R};
use crate::host;
use crate::state::App;
use adbm_core::adb::{misc, perf, report};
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
        "perf:sample" => perf::sample(&app.adb, &a.s(0)).map(v),
        "perf:procs" => Ok(v(perf::procs(&app.adb, &a.s(0), a.int(1).clamp(1, 500) as u32))),
        "perf:crashes" => Ok(v(perf::crash_list(&app.adb, &a.s(0), 200))),
        "perf:anrs" => Ok(v(perf::anr_list(&app.adb, &a.s(0), 200))),
        "perf:gfxReset" => Ok(json!(perf::gfx_reset(&app.adb, &a.s(0), &a.s(1)))),
        "perf:gfx" => perf::gfxinfo(&app.adb, &a.s(0), &a.s(1)).map(v),
        "perf:appProc" => Ok(v(perf::app_proc(&app.adb, &a.s(0), &a.s(1)))),
        "perf:coldStart" => perf::cold_start(&app.adb, &a.s(0), &a.s(1)).map(v),
        "perf:kill" => {
            let pkg = a.s(1);
            if !regex::Regex::new(r"^[a-zA-Z][\w.]*$").unwrap().is_match(&pkg) {
                return Err("包名不合法".into());
            }
            let r = misc::exec_shell(&app.adb, &a.s(0), &format!("am force-stop {}", pkg));
            Ok(json!({"ok": r.ok, "out": r.out}))
        }
        "perf:report" => {
            let rep = report::env_report(&app.adb, &a.s(0))?;
            let dir = paths::downloads_dir().join("ADB手机管家-报告");
            let _ = std::fs::create_dir_all(&dir);
            let safe: String = rep.stamp.chars().map(|c| if c == ':' || c == ' ' { '-' } else { c }).collect();
            let file = dir.join(format!("环境报告-{}.md", safe));
            std::fs::write(&file, &rep.text).map_err(|e| format!("写报告失败：{}", e))?;
            Ok(json!({"path": file.display().to_string(), "dir": dir.display().to_string(), "text": rep.text}))
        }

        // ---------------------------------------------------------- logcat
        "logcat:start" => {
            let serial = a.s(0);
            let opts = a.obj(1);
            let pid = opts
                .get("pid")
                .map(|x| match x {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                })
                .unwrap_or_default();
            let token = opts.get("token").cloned().unwrap_or(json!(0));
            Ok(json!(host::logcat_start(app, &serial, &pid, token)?))
        }
        "logcat:stop" => Ok(json!(host::logcat_stop(app, &a.s(0)))),
        "logcat:clear" => {
            host::logcat_clear(app, &a.s(0));
            Ok(json!(true))
        }
        "logcat:pidOf" => Ok(json!(host::logcat_pid(&app.adb, &a.s(0), &a.s(1)))),

        // ---------------------------------------------------------- 终端 / 自定义命令
        "term:exec" => Ok(v(misc::exec_shell(&app.adb, &a.s(0), &a.s(1)))),
        "cmd:exec" => {
            let serial = a.s(0);
            let scope = a.s(1);
            let text = a.s(2).trim().to_string();
            if text.is_empty() {
                return Err("命令为空".into());
            }
            if scope == "adb" {
                let mut parts: Vec<String> = text.split_whitespace().map(|s| s.to_string()).collect();
                if parts.first().map(|s| s.eq_ignore_ascii_case("adb")).unwrap_or(false) {
                    parts.remove(0);
                }
                let r = app.adb.run(&parts, RunOpts::t(60_000));
                Ok(json!({"ok": r.ok, "out": format!("{}{}", r.stdout, r.stderr), "code": r.code}))
            } else {
                Ok(v(misc::exec_shell(&app.adb, &serial, &text)))
            }
        }

        // ---------------------------------------------------------- 端口
        "port:list" => Ok(v(misc::port_list(&app.adb, &a.s(0), &a.s(1)))),
        "port:change" => misc::port_change(&app.adb, &a.s(0), &a.s(1), &a.s(2), &a.s(3), &a.s(4)).map(v),

        // ---------------------------------------------------------- 存储 / 电池 / 开关
        "store:top" => Ok(v(misc::storage_top(&app.adb, &a.s(0), &a.s(1), a.int(2).clamp(1, 200) as u32))),
        "batt:detail" => Ok(v(misc::battery_detail(&app.adb, &a.s(0)))),
        "toggles:get" => Ok(v(misc::toggles_get(&app.adb, &a.s(0)))),
        "toggles:set" => misc::toggle_set(&app.adb, &a.s(0), &a.s(1), a.b(2)).map(v),
        "screen:offTimeout" => Ok(v(misc::screen_off_timeout(&app.adb, &a.s(0), Some(a.int(1))))),

        _ => { known = false; return Err(String::new()) }
    }
    })();
    if !known { return None }
    Some(r)
}
