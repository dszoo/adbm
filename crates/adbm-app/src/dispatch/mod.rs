//! IPC 分发入口：一条 invoke('adbm') 进来，按 channel 交给各分组处理。
//! 返回值统一是 Electron 时代的信封：{ ok: true, data } / { ok: false, error }。

mod media;
mod perf;
mod screen;
mod system;
mod tools;

use crate::state::App;
use serde_json::Value;
use std::sync::Arc;

pub struct Args<'a>(pub &'a [Value]);

impl<'a> Args<'a> {
    fn raw(&self, i: usize) -> Option<&Value> {
        self.0.get(i).filter(|v| !v.is_null())
    }
    pub fn s(&self, i: usize) -> String {
        match self.raw(i) {
            Some(Value::String(s)) => s.clone(),
            Some(other) => other.to_string(),
            None => String::new(),
        }
    }
    pub fn n(&self, i: usize) -> f64 {
        match self.raw(i) {
            Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
            Some(Value::String(s)) => s.trim().parse().unwrap_or(0.0),
            _ => 0.0,
        }
    }
    pub fn int(&self, i: usize) -> i64 {
        self.n(i).round() as i64
    }
    pub fn b(&self, i: usize) -> bool {
        match self.raw(i) {
            Some(Value::Bool(b)) => *b,
            Some(Value::String(s)) => ["1", "true", "yes", "on"].contains(&s.to_lowercase().as_str()),
            Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0) != 0.0,
            _ => false,
        }
    }
    pub fn obj(&self, i: usize) -> serde_json::Map<String, Value> {
        self.raw(i).and_then(|v| v.as_object()).cloned().unwrap_or_default()
    }
    pub fn arr(&self, i: usize) -> Vec<Value> {
        self.raw(i).and_then(|v| v.as_array()).cloned().unwrap_or_default()
    }
    pub fn strings(&self, i: usize) -> Vec<String> {
        self.arr(i)
            .into_iter()
            .filter_map(|v| match v {
                Value::String(s) => Some(s),
                Value::Null => None,
                other => Some(other.to_string()),
            })
            .collect()
    }
}

type R = Result<Value, String>;

pub fn dispatch(app: &Arc<App>, channel: &str, args: &[Value]) -> Value {
    let a = Args(args);
    let r: R = match system::handle(app, channel, &a) {
        Some(v) => v,
        None => match media::handle(app, channel, &a) {
            Some(v) => v,
            None => match perf::handle(app, channel, &a) {
                Some(v) => v,
                None => match screen::handle(app, channel, &a) {
                    Some(v) => v,
                    None => match tools::handle(app, channel, &a) {
                        Some(v) => v,
                        None => Err(format!("未实现的命令：{}", channel)),
                    },
                },
            },
        },
    };
    match r {
        Ok(data) => match serde_json::to_value(data) {
            Ok(v) => serde_json::json!({"ok": true, "data": v}),
            Err(e) => serde_json::json!({"ok": false, "error": e.to_string()}),
        },
        Err(e) => serde_json::json!({"ok": false, "error": e}),
    }
}
