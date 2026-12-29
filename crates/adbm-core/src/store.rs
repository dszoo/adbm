//! 配置与已保存无线设备（JSON 持久化，路径与旧版一致）

use serde::Serialize;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

#[derive(Debug)]
pub struct Store {
    file: PathBuf,
    inner: Mutex<Config>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub adb_path: String,
    pub wireless: Vec<Value>,
    pub history: Vec<Value>,
    pub settings: Map<String, Value>,
}

fn default_settings() -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("autoReconnect".into(), json!(true));
    m.insert("logcatBuffer".into(), json!(3000));
    m.insert("shotDir".into(), json!(""));
    m.insert("uploadDir".into(), json!("/sdcard/Download"));
    m.insert("defaultAppFilter".into(), json!("third"));
    m.insert("perfInterval".into(), json!(2000));
    m.insert("trayEnabled".into(), json!(true));
    m.insert("hotkeysEnabled".into(), json!(true));
    m.insert("hotkeys".into(), json!({}));
    m.insert("customCmds".into(), json!([]));
    m.insert("lastTab".into(), json!("overview"));
    m.insert("sdkPath".into(), json!(""));
    m.insert("emuHeadless".into(), json!(true));
    m.insert("scrcpyPath".into(), json!(""));
    m.insert("scrcpyOpts".into(), json!({}));
    m
}

impl Default for Config {
    fn default() -> Self {
        Config {
            adb_path: String::new(),
            wireless: Vec::new(),
            history: Vec::new(),
            settings: default_settings(),
        }
    }
}

fn read_into(file: &Path) -> Config {
    let mut cfg = Config::default();
    let Ok(text) = std::fs::read_to_string(file) else {
        return cfg;
    };
    let Ok(v) = serde_json::from_str::<Value>(&text) else {
        return cfg;
    };
    if let Some(s) = v.get("adbPath").and_then(|x| x.as_str()) {
        cfg.adb_path = s.to_string();
    }
    if let Some(a) = v.get("wireless").and_then(|x| x.as_array()) {
        cfg.wireless = a.clone();
    }
    if let Some(a) = v.get("history").and_then(|x| x.as_array()) {
        cfg.history = a.clone();
    }
    if let Some(o) = v.get("settings").and_then(|x| x.as_object()) {
        for (k, val) in o {
            cfg.settings.insert(k.clone(), val.clone());
        }
    }
    cfg
}

impl Store {
    pub fn open(file: PathBuf) -> Self {
        let cfg = read_into(&file);
        Store { file, inner: Mutex::new(cfg) }
    }

    pub fn file(&self) -> PathBuf {
        self.file.clone()
    }

    fn save_with(&self, cfg: &Config) {
        if let Some(dir) = self.file.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let v = json!({
            "adbPath": cfg.adb_path,
            "wireless": cfg.wireless,
            "history": cfg.history,
            "settings": Value::Object(cfg.settings.clone()),
        });
        if let Ok(text) = serde_json::to_string_pretty(&v) {
            let _ = std::fs::write(&self.file, text);
        }
    }

    pub fn snapshot(&self) -> Config {
        self.inner.lock().unwrap().clone()
    }

    pub fn settings(&self) -> Map<String, Value> {
        self.inner.lock().unwrap().settings.clone()
    }

    pub fn setting(&self, key: &str) -> Value {
        self.inner
            .lock()
            .unwrap()
            .settings
            .get(key)
            .cloned()
            .unwrap_or(Value::Null)
    }

    pub fn set_setting(&self, key: &str, value: Value) {
        let mut cfg = self.inner.lock().unwrap();
        cfg.settings.insert(key.to_string(), value);
        self.save_with(&cfg);
    }

    pub fn set_adb_path(&self, p: &str) {
        let mut cfg = self.inner.lock().unwrap();
        cfg.adb_path = p.to_string();
        self.save_with(&cfg);
    }

    // ---------------------------------------------------------- 已存设备
    pub fn wireless(&self) -> Vec<Value> {
        self.inner.lock().unwrap().wireless.clone()
    }

    /// 按 host:port 归一化并写入（同一条只留一份，刷新最近连接时间）
    pub fn upsert_wireless(&self, entry: &Value) -> Vec<Value> {
        let host = entry.get("host").and_then(|x| x.as_str()).unwrap_or("").to_string();
        let port = entry
            .get("port")
            .map(|x| match x {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                _ => String::new(),
            })
            .unwrap_or_default();
        let id = entry
            .get("id")
            .and_then(|x| x.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("{}:{}", host, port));

        let mut cfg = self.inner.lock().unwrap();
        if let Some(pos) = cfg
            .wireless
            .iter()
            .position(|w| w.get("id").and_then(|x| x.as_str()) == Some(id.as_str()))
        {
            let old = cfg.wireless[pos].clone();
            let mut obj = old.as_object().cloned().unwrap_or_default();
            if let Some(n) = entry.as_object() {
                for (k, v) in n {
                    obj.insert(k.clone(), v.clone());
                }
            }
            obj.insert(
                "lastConnected".into(),
                entry.get("lastConnected").cloned().unwrap_or_else(|| {
                    json!(chrono::Local::now().timestamp_millis())
                }),
            );
            cfg.wireless[pos] = Value::Object(obj);
        } else {
            let mut obj = entry.as_object().cloned().unwrap_or_default();
            obj.insert("id".into(), json!(id));
            obj.insert("host".into(), json!(host));
            obj.insert("port".into(), json!(port));
            obj.entry("label".to_string()).or_insert(json!(""));
            obj.entry("autoReconnect".to_string()).or_insert(json!(true));
            obj.entry("lastConnected".to_string())
                .or_insert(json!(chrono::Local::now().timestamp_millis()));
            obj.entry("createdAt".to_string())
                .or_insert(json!(chrono::Local::now().timestamp_millis()));
            cfg.wireless.push(Value::Object(obj));
        }
        let out = cfg.wireless.clone();
        self.save_with(&cfg);
        out
    }

    pub fn remove_wireless(&self, id: &str) -> Vec<Value> {
        let mut cfg = self.inner.lock().unwrap();
        cfg.wireless
            .retain(|w| w.get("id").and_then(|x| x.as_str()) != Some(id));
        let out = cfg.wireless.clone();
        self.save_with(&cfg);
        out
    }

    pub fn touch_wireless(&self, id: &str, patch: &Map<String, Value>) {
        let mut cfg = self.inner.lock().unwrap();
        if let Some(w) = cfg
            .wireless
            .iter_mut()
            .find(|w| w.get("id").and_then(|x| x.as_str()) == Some(id))
        {
            if let Some(obj) = w.as_object_mut() {
                for (k, v) in patch {
                    obj.insert(k.clone(), v.clone());
                }
            }
        }
        self.save_with(&cfg);
    }

    pub fn label_wireless(&self, id: &str, patch: &Map<String, Value>) {
        self.touch_wireless(id, patch);
    }

    // ---------------------------------------------------------- 连接历史
    pub fn add_history(&self, entry: Value) -> Vec<Value> {
        let mut cfg = self.inner.lock().unwrap();
        cfg.history.insert(0, entry);
        cfg.history.truncate(80);
        let out = cfg.history.clone();
        self.save_with(&cfg);
        out
    }

    pub fn history(&self) -> Vec<Value> {
        self.inner.lock().unwrap().history.clone()
    }

    pub fn clear_history(&self) -> () {
        let mut cfg = self.inner.lock().unwrap();
        cfg.history.clear();
        self.save_with(&cfg);
    }
}
