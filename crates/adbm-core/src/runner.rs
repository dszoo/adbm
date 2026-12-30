//! adb.exe 调用层：只 spawn 官方 adb，不实现 ADB 协议

use serde::Serialize;
use std::collections::VecDeque;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use wait_timeout::ChildExt;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// 不弹控制台窗口
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// 完全脱离控制台（qemu 自己申请控制台时用）
pub const DETACHED_PROCESS: u32 = 0x0000_0008;

/// 系统自带 Windows PowerShell 的绝对路径；PATH 被精简/改坏时也能起得来
pub fn powershell() -> PathBuf {
    if let Ok(root) = std::env::var("SystemRoot") {
        let p = PathBuf::from(root)
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        if p.is_file() {
            return p;
        }
    }
    PathBuf::from("powershell.exe")
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct CmdResult {
    pub ok: bool,
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

impl CmdResult {
    pub fn all(&self) -> String {
        let mut s = self.stdout.clone();
        if !self.stderr.is_empty() {
            if !s.is_empty() && !s.ends_with('\n') {
                s.push('\n');
            }
            s.push_str(&self.stderr);
        }
        s.trim().to_string()
    }
    pub fn text(&self) -> String {
        let mut s = self.stdout.clone();
        s.push_str(&self.stderr);
        s
    }
}

#[derive(Clone, Copy)]
pub struct RunOpts {
    pub timeout_ms: u64,
    pub no_log: bool,
    pub kind: &'static str,
}

impl Default for RunOpts {
    fn default() -> Self {
        RunOpts { timeout_ms: 20_000, no_log: false, kind: "" }
    }
}

impl RunOpts {
    pub fn t(ms: u64) -> Self {
        RunOpts { timeout_ms: ms, ..Default::default() }
    }
    pub fn quiet(mut self) -> Self {
        self.no_log = true;
        self
    }
    pub fn kind(mut self, k: &'static str) -> Self {
        self.kind = k;
        self
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct CmdEntry {
    pub id: u64,
    pub ts: i64,
    pub ms: u64,
    pub args: Vec<String>,
    pub cmd: String,
    pub ok: bool,
    pub code: i32,
    pub out: String,
    pub kind: String,
}

const CMD_LOG_MAX: usize = 600;

struct State {
    path: Option<PathBuf>,
    source: String,
    log: VecDeque<CmdEntry>,
    seq: u64,
}

pub struct Adb {
    inner: Mutex<State>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 起一个子进程，带超时；stdout/stderr 各用一个读线程，避免管道写满互相卡死
pub fn spawn_collect(mut cmd: Command, timeout_ms: u64) -> (bool, i32, Vec<u8>, String) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child: Child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return (false, -1, Vec::new(), e.to_string()),
    };
    let mut out = child.stdout.take().unwrap();
    let mut err = child.stderr.take().unwrap();
    let h_out = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = out.read_to_end(&mut b);
        b
    });
    let h_err = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = err.read_to_end(&mut b);
        b
    });

    let dur = Duration::from_millis(timeout_ms.max(1000));
    let status = match child.wait_timeout(dur) {
        Ok(Some(st)) => st,
        Ok(None) => {
            let _ = child.kill();
            let _ = child.wait();
            let ob = h_out.join().unwrap_or_default();
            let eb = h_err.join().unwrap_or_default();
            return (
                false,
                -2,
                ob,
                format!(
                    "命令超时（{}ms）{}",
                    timeout_ms,
                    if eb.is_empty() { String::new() } else { format!("：{}", String::from_utf8_lossy(&eb).trim()) }
                ),
            );
        }
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return (false, -1, Vec::new(), e.to_string());
        }
    };
    let ob = h_out.join().unwrap_or_default();
    let eb = h_err.join().unwrap_or_default();
    let code = status.code().unwrap_or(-1);
    (status.success(), code, ob, String::from_utf8_lossy(&eb).to_string())
}

/// 已经 spawn 的子进程：带超时收输出（stdout/stderr 必须已 piped）
pub fn wait_output(mut child: Child, timeout_ms: u64) -> Option<(Vec<u8>, Vec<u8>)> {
    let mut out = child.stdout.take()?;
    let mut err = child.stderr.take()?;
    let h_out = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = out.read_to_end(&mut b);
        b
    });
    let h_err = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = err.read_to_end(&mut b);
        b
    });
    let dur = Duration::from_millis(timeout_ms.max(1000));
    match child.wait_timeout(dur) {
        Ok(Some(_)) => {}
        Ok(None) => {
            let _ = child.kill();
            let _ = child.wait();
        }
        Err(_) => return None,
    }
    let ob = h_out.join().unwrap_or_default();
    let eb = h_err.join().unwrap_or_default();
    Some((ob, eb))
}

/// 起一个长时间运行的流式子进程（logcat / push 等），调用方自己读 stdout
pub fn spawn_stream(std_path: &PathBuf, args: &[String]) -> std::io::Result<Child> {
    let mut cmd = Command::new(std_path);
    for a in args {
        cmd.arg(a);
    }
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
}

/// 起一个完全脱离控制台的进程（模拟器：避免 qemu 申请控制台弹黑框）
pub fn spawn_detached(program: &str, args: &[String], flag: u32) -> std::io::Result<Child> {
    let mut cmd = Command::new(program);
    for a in args {
        cmd.arg(a);
    }
    #[cfg(windows)]
    {
        cmd.creation_flags(flag);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
}

impl Adb {
    pub fn new(path: Option<PathBuf>, source: &str) -> Self {
        Adb {
            inner: Mutex::new(State {
                path,
                source: source.to_string(),
                log: VecDeque::new(),
                seq: 0,
            }),
        }
    }

    pub fn path(&self) -> Option<PathBuf> {
        self.inner.lock().unwrap().path.clone()
    }

    pub fn source(&self) -> String {
        self.inner.lock().unwrap().source.clone()
    }

    pub fn set(&self, path: Option<PathBuf>, source: &str) {
        let mut st = self.inner.lock().unwrap();
        st.path = path;
        st.source = source.to_string();
    }

    pub fn set_manual(&self, path: PathBuf) -> Result<(), String> {
        if !path.exists() {
            return Err(format!("adb 路径不存在：{}", path.display()));
        }
        self.set(Some(path), "manual");
        Ok(())
    }

    // ------------------------------------------------------------ 日志
    fn push_log(&self, args: &[String], started: i64, ms: u64, r: &CmdResult, kind: &str) {
        let mut st = self.inner.lock().unwrap();
        st.seq += 1;
        let id = st.seq;
        let mut out = r.text().trim().to_string();
        if out.chars().count() > 1200 {
            out = out.chars().take(1200).collect::<String>() + "\n…（已截断）";
        }
        let entry = CmdEntry {
            id,
            ts: started,
            ms,
            args: args.to_vec(),
            cmd: format!("adb {}", args.join(" ")),
            ok: r.ok,
            code: r.code,
            out,
            kind: kind.to_string(),
        };
        st.log.push_back(entry);
        while st.log.len() > CMD_LOG_MAX {
            st.log.pop_front();
        }
    }

    pub fn log(&self) -> Vec<CmdEntry> {
        self.inner.lock().unwrap().log.iter().cloned().collect()
    }

    pub fn clear_log(&self) {
        self.inner.lock().unwrap().log.clear();
    }

    // ------------------------------------------------------------ 执行
    pub fn run(&self, args: &[String], opts: RunOpts) -> CmdResult {
        let started = now_ms();
        let t0 = Instant::now();
        let path = self.path();
        let r = match path {
            None => CmdResult {
                ok: false,
                code: -1,
                stdout: String::new(),
                stderr: "未找到 adb 可执行文件，请在侧栏「adb」里指定路径".into(),
            },
            Some(p) => {
                let mut cmd = Command::new(&p);
                for a in args {
                    cmd.arg(a);
                }
                let (ok, code, out, err) = spawn_collect(cmd, opts.timeout_ms);
                CmdResult {
                    ok,
                    code,
                    stdout: String::from_utf8_lossy(&out).to_string(),
                    stderr: err,
                }
            }
        };
        if !opts.no_log {
            self.push_log(args, started, t0.elapsed().as_millis() as u64, &r, opts.kind);
        }
        r
    }

    /// 二进制输出（screencap / exec-out cat）
    pub fn run_buf(&self, args: &[String], opts: RunOpts) -> (bool, i32, Vec<u8>, String) {
        match self.path() {
            None => (false, -1, Vec::new(), "未找到 adb".into()),
            Some(p) => {
                let mut cmd = Command::new(&p);
                for a in args {
                    cmd.arg(a);
                }
                spawn_collect(cmd, opts.timeout_ms)
            }
        }
    }

    pub fn args(&self, parts: &[&str]) -> Vec<String> {
        parts.iter().map(|s| s.to_string()).collect()
    }

    pub fn shell(&self, serial: &str, cmd_text: &str, opts: RunOpts) -> CmdResult {
        let args: Vec<String> = vec![
            "-s".into(),
            serial.into(),
            "shell".into(),
            cmd_text.into(),
        ];
        self.run(&args, opts)
    }

    pub fn shell_text(&self, serial: &str, cmd_text: &str, opts: RunOpts) -> String {
        let r = self.shell(serial, cmd_text, opts);
        let mut s = r.stdout.clone();
        if !r.ok {
            s.push_str(&r.stderr);
        }
        s
    }

    pub fn replay(&self, id: u64) -> Result<CmdResult, String> {
        let entry = {
            let st = self.inner.lock().unwrap();
            st.log.iter().find(|e| e.id == id).cloned()
        };
        let Some(e) = entry else {
            return Err("这条命令已被清理".into());
        };
        Ok(self.run(&e.args, RunOpts::t(60_000).kind("replay")))
    }

    // ------------------------------------------------------------ 常用命令
    pub fn version(&self) -> CmdResult {
        self.run(&self.args(&["version"]), RunOpts::t(8000))
    }

    pub fn start_server(&self) -> CmdResult {
        self.run(&self.args(&["start-server"]), RunOpts::t(20_000))
    }

    pub fn kill_server(&self) -> CmdResult {
        self.run(&self.args(&["kill-server"]), RunOpts::t(15_000))
    }

    pub fn restart_server(&self) -> CmdResult {
        let _ = self.kill_server();
        std::thread::sleep(Duration::from_millis(400));
        self.start_server()
    }

    /// 2 秒轮询会一直调这个，不进命令日志
    pub fn devices_raw(&self) -> CmdResult {
        self.run(&self.args(&["devices", "-l"]), RunOpts::t(12_000).quiet().kind("poll"))
    }

    pub fn mdns_raw(&self) -> CmdResult {
        self.run(&self.args(&["mdns", "services"]), RunOpts::t(6000).quiet().kind("poll"))
    }
}
