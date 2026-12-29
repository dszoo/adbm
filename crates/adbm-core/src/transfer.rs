//! 文件传输队列：adb push / pull 统一走这里，并发 2、进度轮询、失败重试。
//! 新版 adb 走管道时不再打印中间 `[NN%]`，所以进度改为「已落盘字节数」轮询。

use serde::Serialize;
use std::collections::VecDeque;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

const MAX_PARALLEL: usize = 2;

#[derive(Clone, Debug)]
pub struct Task {
    pub id: i64,
    pub kind: String, // push | pull
    pub serial: String,
    pub local: String,
    pub remote: String,
    pub name: String,
    pub total: u64,
    pub state: String, // queued | running | done | error | canceled
    pub percent: u32,
    pub bytes: u64,
    pub speed: u64,
    pub error: String,
    pub started_at: i64,
    pub ended_at: i64,
    pub last_msg: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TaskPub {
    pub id: i64,
    pub kind: String,
    pub serial: String,
    pub name: String,
    pub local: String,
    pub remote: String,
    pub state: String,
    pub percent: u32,
    pub bytes: u64,
    pub total: u64,
    pub speed: u64,
    pub error: String,
    pub started_at: i64,
    pub ended_at: i64,
}

impl Task {
    fn pub_self(&self) -> TaskPub {
        TaskPub {
            id: self.id,
            kind: self.kind.clone(),
            serial: self.serial.clone(),
            name: self.name.clone(),
            local: self.local.clone(),
            remote: self.remote.clone(),
            state: self.state.clone(),
            percent: self.percent,
            bytes: self.bytes,
            total: self.total,
            speed: self.speed,
            error: self.error.clone(),
            started_at: self.started_at,
            ended_at: self.ended_at,
        }
    }
}

struct Shared {
    tasks: Vec<Task>,
    pending: VecDeque<i64>,
    adb_path: String,
    kills: std::collections::HashMap<i64, Arc<Mutex<Option<Child>>>>,
}

static SHARED: OnceLock<Mutex<Shared>> = OnceLock::new();
static RUNNING: AtomicUsize = AtomicUsize::new(0);
static SEQ: AtomicUsize = AtomicUsize::new(1);
type Notify = Box<dyn Fn(Vec<TaskPub>) + Send + Sync>;
static NOTIFY: Mutex<Option<Notify>> = Mutex::new(None);

fn shared() -> &'static Mutex<Shared> {
    SHARED.get_or_init(|| {
        Mutex::new(Shared {
            tasks: Vec::new(),
            pending: VecDeque::new(),
            adb_path: String::new(),
            kills: std::collections::HashMap::new(),
        })
    })
}

pub fn init(adb_path: &str, f: Notify) {
    *NOTIFY.lock().unwrap() = Some(f);
    shared().lock().unwrap().adb_path = adb_path.to_string();
}

pub fn set_adb_path(adb_path: &str) {
    shared().lock().unwrap().adb_path = adb_path.to_string();
}

fn notify() {
    if let Some(cb) = NOTIFY.lock().unwrap().as_ref() {
        cb(list());
    }
}

pub fn list() -> Vec<TaskPub> {
    shared().lock().unwrap().tasks.iter().map(|t| t.pub_self()).collect()
}

pub fn local_size(p: &str) -> u64 {
    std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
}

pub fn add(kind: &str, serial: &str, local: &str, remote: &str, name: &str, size: u64) -> i64 {
    let id = SEQ.fetch_add(1, Ordering::SeqCst) as i64;
    let base = if !local.is_empty() { local } else { remote };
    let nm = if name.is_empty() {
        Path::new(base)
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| base.to_string())
    } else {
        name.to_string()
    };
    {
        let mut g = shared().lock().unwrap();
        g.tasks.push(Task {
            id,
            kind: kind.to_string(),
            serial: serial.to_string(),
            local: local.to_string(),
            remote: remote.to_string(),
            name: nm,
            total: size,
            state: "queued".into(),
            percent: 0,
            bytes: 0,
            speed: 0,
            error: String::new(),
            started_at: 0,
            ended_at: 0,
            last_msg: String::new(),
        });
        g.pending.push_back(id);
    }
    notify();
    pump();
    id
}

fn pump() {
    loop {
        if RUNNING.load(Ordering::SeqCst) >= MAX_PARALLEL {
            return;
        }
        let id = {
            let mut g = shared().lock().unwrap();
            match g.pending.pop_front() {
                Some(v) => v,
                None => return,
            }
        };
        let exist = {
            let g = shared().lock().unwrap();
            g.tasks.iter().find(|t| t.id == id).map(|t| t.state == "queued").unwrap_or(false)
        };
        if !exist {
            continue;
        }
        RUNNING.fetch_add(1, Ordering::SeqCst);
        std::thread::spawn(move || run_task(id));
    }
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn run_task(id: i64) {
    let (kind, serial, local, remote, total, adb_path) = {
        let mut g = shared().lock().unwrap();
        let Some(t) = g.tasks.iter_mut().find(|t| t.id == id) else {
            RUNNING.fetch_sub(1, Ordering::SeqCst);
            return;
        };
        t.state = "running".into();
        t.started_at = chrono::Local::now().timestamp_millis();
        t.percent = 0;
        t.bytes = 0;
        t.error.clear();
        (
            t.kind.clone(),
            t.serial.clone(),
            t.local.clone(),
            t.remote.clone(),
            t.total,
            g.adb_path.clone(),
        )
    };
    notify();

    let args: Vec<String> = if kind == "push" {
        vec!["-s".into(), serial.clone(), "push".into(), local.clone(), remote.clone()]
    } else {
        vec!["-s".into(), serial.clone(), "pull".into(), remote.clone(), local.clone()]
    };

    let mut cmd = Command::new(if adb_path.is_empty() { "adb" } else { &adb_path });
    cmd.args(&args).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::runner::CREATE_NO_WINDOW);
    }
    let Ok(mut child) = cmd.spawn() else {
        finish(id, -1, "启动 adb 失败");
        return;
    };

    let kill_slot: Arc<Mutex<Option<Child>>> = Arc::new(Mutex::new(None));
    if let Ok(mut m) = shared().lock() {
        m.kills.insert(id, kill_slot.clone());
    }
    let sink = Arc::new(Mutex::new((String::new(), String::new())));
    let mut handles = Vec::new();
    if let Some(mut s) = child.stdout.take() {
        let sink2 = sink.clone();
        handles.push(std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = s.read(&mut buf) {
                if n == 0 {
                    break;
                }
                sink2.lock().unwrap().0.push_str(&String::from_utf8_lossy(&buf[..n]));
            }
        }));
    }
    if let Some(mut s) = child.stderr.take() {
        let sink2 = sink.clone();
        handles.push(std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = s.read(&mut buf) {
                if n == 0 {
                    break;
                }
                sink2.lock().unwrap().1.push_str(&String::from_utf8_lossy(&buf[..n]));
            }
        }));
    }

    let local_file = if kind == "pull" {
        PathBuf::from(&local).join(Path::new(&remote).file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default())
    } else {
        PathBuf::new()
    };
    let quote_remote = sh_quote(&remote);
    let push_adb = if adb_path.is_empty() { "adb".to_string() } else { adb_path.clone() };

    let mut code: i32 = -1;
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                code = st.code().unwrap_or(-1);
                break;
            }
            Ok(None) => {
                // 进度：push 读设备端目标大小，pull 读本机落盘大小
                let canceled = {
                    let g = shared().lock().unwrap();
                    g.tasks.iter().find(|t| t.id == id).map(|t| t.state == "canceled").unwrap_or(true)
                };
                if canceled {
                    let _ = child.kill();
                    let _ = child.wait();
                    code = -1;
                    break;
                }
                if total > 0 {
                    let mut bytes: u64 = 0;
                    if kind == "push" {
                        let out = Command::new(&push_adb)
                            .arg("-s")
                            .arg(&serial)
                            .arg("shell")
                            .arg(format!("stat -c %s {}", quote_remote))
                            .stdout(Stdio::piped())
                            .stderr(Stdio::null())
                            .creation_flags_no_window()
                            .output();
                        if let Ok(o) = out {
                            bytes = String::from_utf8_lossy(&o.stdout)
                                .split_whitespace()
                                .next()
                                .and_then(|s| s.parse::<u64>().ok())
                                .unwrap_or(0);
                        }
                        if bytes == 0 {
                            if let Ok(o) = Command::new(&push_adb)
                                .arg("-s")
                                .arg(&serial)
                                .arg("shell")
                                .arg(format!("du -sb {} 2>/dev/null | cut -f1", quote_remote))
                                .stdout(Stdio::piped())
                                .creation_flags_no_window()
                                .output()
                            {
                                bytes = String::from_utf8_lossy(&o.stdout)
                                    .split_whitespace()
                                    .next()
                                    .and_then(|s| s.parse::<u64>().ok())
                                    .unwrap_or(0);
                            }
                        }
                    } else {
                        bytes = std::fs::metadata(&local_file).map(|m| m.len()).unwrap_or(0);
                    }
                    if bytes > 0 && (bytes as f64) <= total as f64 * 1.02 {
                        let pct = ((bytes as f64 / total as f64) * 100.0).round().clamp(0.0, 99.0) as u32;
                        let mut g = shared().lock().unwrap();
                        if let Some(t) = g.tasks.iter_mut().find(|t| t.id == id) {
                            if pct > t.percent {
                                t.percent = pct;
                                t.bytes = bytes;
                                let dt = (chrono::Local::now().timestamp_millis() - t.started_at) as f64 / 1000.0;
                                if dt > 0.8 {
                                    t.speed = (bytes as f64 / dt).round() as u64;
                                }
                            }
                        }
                        drop(g);
                        notify();
                    }
                }
                // 收集进度行
                let msgs = {
                    let s = sink.lock().unwrap();
                    format!("{}{}", s.0, s.1)
                };
                let last_line = msgs.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("").trim().to_string();
                if !last_line.is_empty() {
                    let mut g = shared().lock().unwrap();
                    if let Some(t) = g.tasks.iter_mut().find(|t| t.id == id) {
                        t.last_msg = last_line.clone();
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
            Err(_) => break,
        }
    }
    // 存一下 kill 槽位（供取消后用），本任务已结束即释放
    *kill_slot.lock().unwrap() = None;
    for h in handles {
        let _ = h.join();
    }
    let last = {
        let g = shared().lock().unwrap();
        g.tasks.iter().find(|t| t.id == id).map(|t| t.last_msg.clone()).unwrap_or_default()
    };
    finish(id, code, &last);
}

trait NoWindowGuard {
    fn creation_flags_no_window(&mut self) -> &mut Self;
}
impl NoWindowGuard for Command {
    fn creation_flags_no_window(&mut self) -> &mut Self {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            self.creation_flags(crate::runner::CREATE_NO_WINDOW);
        }
        self
    }
}

fn finish(id: i64, code: i32, last_msg: &str) {
    {
        let mut g = shared().lock().unwrap();
        g.kills.remove(&id);
        if let Some(t) = g.tasks.iter_mut().find(|t| t.id == id) {
            t.ended_at = chrono::Local::now().timestamp_millis();
            let low = last_msg.to_lowercase();
            if t.state == "canceled" {
                t.error = "已取消".into();
            } else if code == 0 && !(low.contains("error:") || low.contains("failed") || low.contains("no such file") || low.contains("not found")) {
                t.state = "done".into();
                t.percent = 100;
                if t.total > 0 {
                    t.bytes = t.total;
                }
                t.speed = 0;
            } else {
                t.state = "error".into();
                t.error = if last_msg.trim().is_empty() {
                    format!("adb 退出码 {}", code)
                } else {
                    last_msg.trim().chars().take(200).collect()
                };
            }
            t.last_msg.clear();
        }
    }
    RUNNING.fetch_sub(1, Ordering::SeqCst);
    notify();
    pump();
}

pub fn cancel(id: i64) -> bool {
    let mut g = shared().lock().unwrap();
    let Some(t) = g.tasks.iter_mut().find(|t| t.id == id) else { return false };
    if t.state == "running" {
        t.state = "canceled".into();
        drop(g);
        notify();
        return true;
    }
    if t.state == "queued" {
        t.state = "canceled".into();
        t.ended_at = chrono::Local::now().timestamp_millis();
        t.error = "已取消".into();
        g.pending.retain(|x| *x != id);
        drop(g);
        notify();
        return true;
    }
    false
}

pub fn retry(id: i64) -> bool {
    let mut g = shared().lock().unwrap();
    let Some(t) = g.tasks.iter_mut().find(|t| t.id == id) else { return false };
    if t.state == "running" || t.state == "queued" {
        return false;
    }
    t.state = "queued".into();
    t.percent = 0;
    t.bytes = 0;
    t.speed = 0;
    t.error.clear();
    t.started_at = 0;
    t.ended_at = 0;
    g.pending.push_back(id);
    drop(g);
    notify();
    pump();
    true
}

pub fn clear_done() -> usize {
    let mut g = shared().lock().unwrap();
    let before = g.tasks.len();
    g.tasks.retain(|t| t.state != "done" && t.state != "canceled");
    let n = before - g.tasks.len();
    drop(g);
    notify();
    n
}

pub fn remove_one(id: i64) -> bool {
    let mut g = shared().lock().unwrap();
    if let Some(t) = g.tasks.iter().find(|t| t.id == id) {
        if t.state == "running" || t.state == "queued" {
            return false;
        }
    } else {
        return false;
    }
    g.tasks.retain(|t| t.id != id);
    drop(g);
    notify();
    true
}

pub fn clear_all() -> bool {
    {
        let mut g = shared().lock().unwrap();
        for (_, child) in g.kills.iter_mut() {
            if let Some(c) = child.lock().unwrap().as_mut() {
                let _ = c.kill();
            }
        }
        g.tasks.clear();
        g.pending.clear();
    }
    notify();
    true
}

pub fn wait_all() -> Vec<TaskPub> {
    loop {
        let busy = {
            let g = shared().lock().unwrap();
            g.tasks.iter().any(|t| t.state == "running" || t.state == "queued")
        };
        if !busy {
            return list();
        }
        std::thread::sleep(std::time::Duration::from_millis(400));
    }
}
