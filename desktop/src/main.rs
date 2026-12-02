//! 墨池桌面版的殼。
//!
//! 做的事只有三件，畫面和功能全部照舊是 web6 網頁：
//! 1. 背景開 server.py（跟 start-web6.bat 一樣的環境變數），已經開著就直接接上；
//! 2. 開一個 WebView2 視窗顯示 http://127.0.0.1:埠/（跟 Edge 同一個引擎）；
//! 3. 關掉視窗時把自己開的伺服器（連它開的子程式）一起收掉。
//!
//! 「跟網頁一模一樣」要另外補的：拖放檔案交給網頁、Ctrl+滾輪縮放、讀剪貼簿、
//! target=_blank（同站開新視窗、外站交給預設瀏覽器）、網頁要求全螢幕時視窗跟著全螢幕、標題跟著網頁。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{self, File};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::webview::{NewWindowFeatures, NewWindowResponse};
use tauri::window::Color;
use tauri::{AppHandle, RunEvent, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent, Wry};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// start-web6.bat 的預設埠
const DEFAULT_PORT: u16 = 8796;
/// web6 的 theme-color：視窗還沒畫出來之前的底色，不要白一下
const BG: Color = Color(0x0f, 0x12, 0x17, 0xff);
/// 伺服器最多等多久（第一次啟動要載入詞庫）
const BOOT_TIMEOUT: Duration = Duration::from_secs(90);

static POPUPS: AtomicUsize = AtomicUsize::new(0);
/// 自己開的伺服器（接上別人開的就是 None：關視窗時不動它）
static SERVER: Mutex<Option<Child>> = Mutex::new(None);

fn is_root(dir: &Path) -> bool {
    dir.join("server.py").is_file() && dir.join("web6").join("index.html").is_file()
}

/// 墨池的資料夾：MOCHI_ROOT，不然從 exe 所在的資料夾往上找有 server.py 和 web6 的那一層
fn find_root() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("MOCHI_ROOT") {
        let p = PathBuf::from(p);
        if is_root(&p) {
            return Some(p);
        }
    }
    let exe = std::env::current_exe().ok()?;
    exe.ancestors().skip(1).find(|d| is_root(d)).map(Path::to_path_buf)
}

fn port() -> u16 {
    std::env::var("PORT").ok().and_then(|p| p.trim().parse().ok()).unwrap_or(DEFAULT_PORT)
}

/// 這個埠上是不是墨池（首頁回 200、內容有「墨池」）。不打 /api/ping：它會去問 ComfyUI，ComfyUI 卡住要等 8 秒。
fn is_mochi(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return false;
    };
    let _ = s.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = s.set_write_timeout(Some(Duration::from_secs(1)));
    let req = format!("GET / HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if s.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = Vec::new();
    let mut chunk = [0u8; 16384];
    while buf.len() < 512 * 1024 {
        match s.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
        let text = String::from_utf8_lossy(&buf);
        if text.contains("墨池") {
            break;
        }
    }
    let text = String::from_utf8_lossy(&buf);
    let ok = text.starts_with("HTTP/1.") && text.lines().next().is_some_and(|l| l.contains(" 200"));
    ok && text.contains("墨池")
}

/// 跟 start-web6.bat 一樣：先找 python，再找 py -3，要 3.9 以上
fn find_python() -> Option<(String, Vec<String>)> {
    let check = ["-c", "import sys; raise SystemExit(sys.version_info < (3, 9))"];
    for (exe, pre) in [("python", vec![]), ("py", vec!["-3".to_string()])] {
        let ok = Command::new(exe)
            .args(&pre)
            .args(check)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .is_ok_and(|s| s.success());
        if ok {
            return Some((exe.to_string(), pre));
        }
    }
    None
}

fn log_path(root: &Path) -> PathBuf {
    root.join("data").join("desktop-server.log")
}

/// 開 server.py。輸出寫到 data/desktop-server.log（原本在黑色視窗裡的那些字）。
fn spawn_server(root: &Path, port: u16) -> Result<Child, String> {
    let (exe, pre) = find_python().ok_or_else(|| {
        "找不到 Python 3.9 以上。請先安裝 Python（安裝時勾選 Add python.exe to PATH）。\nPython 3.9 or newer not found.".to_string()
    })?;
    let log = log_path(root);
    let _ = fs::create_dir_all(log.parent().unwrap());
    let out = File::create(&log).map_err(|e| format!("寫不了 {}：{e}", log.display()))?;
    let err = out.try_clone().map_err(|e| e.to_string())?;
    let mut cmd = Command::new(&exe);
    cmd.args(&pre)
        .arg("server.py")
        .current_dir(root)
        .env("WEB_DIR", "web6")
        .env("PORT", port.to_string())
        .env("PYTHONUTF8", "1")
        .env("PYTHONUNBUFFERED", "1")
        .env_remove("OPEN_BROWSER")
        .stdin(Stdio::null())
        .stdout(out)
        .stderr(err)
        // 沒有視窗的主控台：它再開的子程式（烘卡面、下載）也跟著沒有視窗
        .creation_flags(CREATE_NO_WINDOW);
    if std::env::var_os("HOST").is_none() {
        cmd.env("HOST", "0.0.0.0"); // 跟 start-web6.bat 一樣（Tailscale 也連得到）
    }
    let child = cmd.spawn().map_err(|e| format!("開不了伺服器（{exe}）：{e}"))?;
    tie_to_us(&child);
    Ok(child)
}

/// 把伺服器放進「這個程式結束就全部結束」的工作群組：視窗關掉、甚至殼當掉，伺服器和它開的子程式都不會留在背景。
fn tie_to_us(child: &Child) {
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::*;
    unsafe {
        let Ok(job) = CreateJobObjectW(None, windows::core::PCWSTR::null()) else {
            return;
        };
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let _ = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        let _ = AssignProcessToJobObject(job, HANDLE(child.as_raw_handle()));
        // 不關這個 handle（HANDLE 不會自己關）：程式結束時系統才關，那時整組一起收掉
        let _ = job;
    }
}

fn log_tail(root: &Path, lines: usize) -> String {
    let text = fs::read(log_path(root)).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    let all: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    all[all.len().saturating_sub(lines)..].join("\n")
}

fn splash(win: &WebviewWindow, func: &str, text: &str) {
    let arg = serde_json::to_string(text).unwrap_or_else(|_| "\"\"".into());
    let _ = win.eval(format!("window.{func} && window.{func}({arg})"));
}

/// 背景：接上或開伺服器，好了就把視窗換成墨池
fn boot(win: WebviewWindow) {
    let port = port();
    let url = format!("http://127.0.0.1:{port}/");
    if is_mochi(port) {
        let _ = win.navigate(url.parse().unwrap());
        return;
    }
    let Some(root) = find_root() else {
        splash(&win, "fail", "找不到墨池的資料夾（要有 server.py 和 web6）。\n把這個 exe 放在墨池資料夾裡，或設定 MOCHI_ROOT。");
        return;
    };
    // 埠被別的程式占著（不是墨池）：不要再開一份，講清楚
    if TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(300)).is_ok() {
        // 可能是墨池剛好在啟動中：等一下再看一次
        std::thread::sleep(Duration::from_secs(2));
        if is_mochi(port) {
            let _ = win.navigate(url.parse().unwrap());
            return;
        }
        splash(&win, "fail", &format!("埠 {port} 被別的程式占用了。\n關掉那個程式，或設定環境變數 PORT 換一個埠。"));
        return;
    }
    let child = match spawn_server(&root, port) {
        Ok(c) => c,
        Err(e) => {
            splash(&win, "fail", &e);
            return;
        }
    };
    *SERVER.lock().unwrap() = Some(child);
    let start = Instant::now();
    loop {
        if is_mochi(port) {
            let _ = win.navigate(url.parse().unwrap());
            return;
        }
        let exited = SERVER.lock().unwrap().as_mut().and_then(|c| c.try_wait().ok().flatten());
        if let Some(status) = exited {
            let tail = log_tail(&root, 12);
            splash(&win, "fail", &format!("伺服器結束了（{status}）。\n{tail}\n\n完整紀錄：data\\desktop-server.log"));
            return;
        }
        if start.elapsed() > BOOT_TIMEOUT {
            splash(&win, "fail", &format!("伺服器 {} 秒還沒好。\n{}\n\n完整紀錄：data\\desktop-server.log", BOOT_TIMEOUT.as_secs(), log_tail(&root, 12)));
            return;
        }
        let secs = start.elapsed().as_secs();
        if secs >= 3 {
            splash(&win, "setMsg", &format!("啟動伺服器中…（{secs} 秒）"));
        }
        std::thread::sleep(Duration::from_millis(150));
    }
}

fn open_external(url: &str) {
    // 交給預設瀏覽器（跟網頁上點外部連結一樣開在瀏覽器）
    let _ = Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).creation_flags(CREATE_NO_WINDOW).spawn();
}

fn same_site(url: &Url, port: u16) -> bool {
    matches!(url.scheme(), "http" | "https")
        && matches!(url.host_str(), Some("127.0.0.1") | Some("localhost"))
        && url.port_or_known_default() == Some(port)
}

/// 網頁開新分頁（target=_blank、window.open）：同站開一個新的墨池視窗，外站交給預設瀏覽器
fn on_new_window(app: &AppHandle, url: Url, features: NewWindowFeatures) -> NewWindowResponse<Wry> {
    let port = port();
    if !(same_site(&url, port) || matches!(url.scheme(), "about" | "blob" | "data")) {
        open_external(url.as_str());
        return NewWindowResponse::Deny;
    }
    let n = POPUPS.fetch_add(1, Ordering::Relaxed);
    let builder = WebviewWindowBuilder::new(app, format!("popup-{n}"), WebviewUrl::External("about:blank".parse().unwrap()))
        .window_features(features)
        .title("墨池");
    match configure(app, builder).build() {
        Ok(window) => {
            hook_fullscreen(&window);
            NewWindowResponse::Create { window }
        }
        Err(_) => {
            open_external(url.as_str());
            NewWindowResponse::Deny
        }
    }
}

/// 每個墨池視窗共用的設定
fn configure<'a>(app: &AppHandle, b: WebviewWindowBuilder<'a, Wry, AppHandle>) -> WebviewWindowBuilder<'a, Wry, AppHandle> {
    let app = app.clone();
    b.background_color(BG)
        // 拖圖片、檔案進來交給網頁處理（不攔下來）
        .disable_drag_drop_handler()
        // Ctrl+滾輪、Ctrl+加減號縮放，跟瀏覽器一樣
        .zoom_hotkeys_enabled(true)
        // 助手配牌「貼上」要讀剪貼簿
        .enable_clipboard_access()
        .devtools(true)
        .on_document_title_changed(|w, title| {
            let _ = w.set_title(if title.trim().is_empty() { "墨池" } else { &title });
        })
        .on_new_window(move |url, features| on_new_window(&app, url, features))
}

/// 網頁要求全螢幕（看片、教學）時視窗跟著全螢幕；按 Esc 退出時跟著退
fn hook_fullscreen(win: &WebviewWindow) {
    let w = win.clone();
    let _ = win.with_webview(move |pv| unsafe {
        use webview2_com::ContainsFullScreenElementChangedEventHandler;
        let Ok(core) = pv.controller().CoreWebView2() else {
            return;
        };
        let handler = ContainsFullScreenElementChangedEventHandler::create(Box::new(move |sender, _| {
            if let Some(s) = sender {
                let mut on = windows::core::BOOL::default();
                s.ContainsFullScreenElement(&mut on)?;
                let w = w.clone();
                let on = on.as_bool();
                std::thread::spawn(move || {
                    let _ = w.set_fullscreen(on);
                });
            }
            Ok(())
        }));
        let mut token = 0i64;
        let _ = core.add_ContainsFullScreenElementChanged(&handler, &mut token);
    });
}

fn stop_server() {
    if let Some(mut c) = SERVER.lock().unwrap().take() {
        let _ = c.kill();
        let _ = c.wait();
    }
}

fn main() {
    let app = tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();
            let builder = WebviewWindowBuilder::new(&handle, "main", WebviewUrl::App("index.html".into()))
                .title("墨池")
                .inner_size(1440.0, 900.0)
                .min_inner_size(360.0, 480.0)
                .center();
            let win = configure(&handle, builder).build()?;
            hook_fullscreen(&win);
            std::thread::spawn(move || boot(win));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("墨池桌面版啟動失敗");
    app.run(|app, event| match event {
        // 主視窗關掉就整個結束（開原圖那些小視窗一起關）
        RunEvent::WindowEvent { label, event: WindowEvent::Destroyed, .. } if label == "main" => {
            app.exit(0);
        }
        RunEvent::Exit => stop_server(),
        _ => {}
    });
}
