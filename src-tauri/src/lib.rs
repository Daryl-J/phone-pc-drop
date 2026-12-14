use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, RunEvent, WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as AutostartManagerExt};
use tauri_plugin_global_shortcut::{
    Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState,
};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const LOCAL_DAEMON_PORT: u16 = 43821;
const MAX_LOG_SIZE_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Default)]
struct DaemonState {
    child: Mutex<Option<Child>>,
}

fn resolve_local_data_dir() -> PathBuf {
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let trimmed = local_app_data.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("DesktopDrop");
        }
    }
    if let Ok(user_profile) = std::env::var("USERPROFILE") {
        let trimmed = user_profile.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed)
                .join("AppData")
                .join("Local")
                .join("DesktopDrop");
        }
    }
    std::env::temp_dir().join("DesktopDrop")
}

fn resolve_drop_dir() -> PathBuf {
    let settings_path = resolve_local_data_dir().join("settings.json");
    if let Ok(raw) = fs::read_to_string(&settings_path) {
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(custom_dir) = json.get("dropDir").and_then(|v| v.as_str()) {
                let trimmed = custom_dir.trim();
                if !trimmed.is_empty() {
                    return PathBuf::from(trimmed);
                }
            }
        }
    }

    if let Ok(user_profile) = std::env::var("USERPROFILE") {
        let trimmed = user_profile.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("Desktop").join("手机直传");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("Desktop").join("手机直传");
        }
    }

    resolve_local_data_dir().join("手机直传")
}

fn open_daemon_log_file() -> Option<(File, PathBuf)> {
    let logs_dir = resolve_local_data_dir().join("logs");
    fs::create_dir_all(&logs_dir).ok()?;
    let log_path = logs_dir.join("daemon.log");

    if let Ok(meta) = fs::metadata(&log_path) {
        if meta.len() > MAX_LOG_SIZE_BYTES {
            let backup_path = logs_dir.join("daemon.log.1");
            let _ = fs::remove_file(&backup_path);
            let _ = fs::rename(&log_path, &backup_path);
        }
    }

    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .ok()?;
    Some((file, log_path))
}

fn append_host_log(message: &str) {
    if let Some((mut file, _)) = open_daemon_log_file() {
        let _ = writeln!(file, "[HOST] {message}");
    }
}

fn find_system_node_exe() -> PathBuf {
    let candidates = [
        std::env::var_os("ProgramFiles")
            .map(|p| PathBuf::from(p).join("nodejs").join("node.exe")),
        std::env::var_os("ProgramFiles(x86)")
            .map(|p| PathBuf::from(p).join("nodejs").join("node.exe")),
        Some(PathBuf::from(r"E:\Node.js\node.exe")),
    ];

    for candidate in candidates.into_iter().flatten() {
        if candidate.is_file() {
            return candidate;
        }
    }

    PathBuf::from("node")
}

fn strip_windows_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

fn check_runtime_root(root: &Path) -> Option<(PathBuf, PathBuf, PathBuf)> {
    let clean_root = strip_windows_verbatim_prefix(root);
    let main_js = clean_root.join("desktop").join("main.js");
    if !main_js.is_file() {
        return None;
    }

    let bundled_node = clean_root.join("node.exe");
    let node_exe = if bundled_node.is_file() {
        bundled_node
    } else {
        find_system_node_exe()
    };

    Some((node_exe, main_js, clean_root))
}

fn resolve_runtime_paths(app: &AppHandle) -> Option<(PathBuf, PathBuf, PathBuf)> {
    if let Ok(resource_dir) = app.path().resource_dir() {
        let packaged_candidates = [
            resource_dir.join("runtime"),
            resource_dir.join("runtime").join("dist-bundle"),
            resource_dir.join("_up_").join("dist-bundle"),
        ];
        for candidate in &packaged_candidates {
            if let Some(found) = check_runtime_root(candidate) {
                return Some(found);
            }
        }
    }

    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let exe_candidates = [
                exe_dir.join("runtime"),
                exe_dir.join("resources").join("runtime"),
            ];
            for candidate in &exe_candidates {
                if let Some(found) = check_runtime_root(candidate) {
                    return Some(found);
                }
            }

            // Dev fallback: walk up from target/(debug|release) to locate repo desktop/main.js
            let mut ancestor = Some(exe_dir);
            for _ in 0..6 {
                if let Some(dir) = ancestor {
                    if let Some(found) = check_runtime_root(dir) {
                        return Some(found);
                    }
                    ancestor = dir.parent();
                } else {
                    break;
                }
            }
        }
    }

    let manifest_parent = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    check_runtime_root(&manifest_parent)
}

fn spawn_node_daemon(app: &AppHandle) {
    let Some((node_exe, main_js, working_dir)) = resolve_runtime_paths(app) else {
        append_host_log("Unable to locate runtime/desktop/main.js; skipping daemon spawn.");
        return;
    };

    let mut cmd = Command::new(&node_exe);
    cmd.arg(&main_js)
        .current_dir(&working_dir)
        .stdin(Stdio::null());

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    if let Some((stdout_file, log_path)) = open_daemon_log_file() {
        if let Ok(stderr_file) = stdout_file.try_clone() {
            cmd.stdout(Stdio::from(stdout_file))
                .stderr(Stdio::from(stderr_file));
            append_host_log(&format!(
                "Launching Node daemon: node={} entry={} cwd={} log={}",
                node_exe.display(),
                main_js.display(),
                working_dir.display(),
                log_path.display()
            ));
        } else {
            cmd.stdout(Stdio::null()).stderr(Stdio::null());
        }
    } else {
        cmd.stdout(Stdio::null()).stderr(Stdio::null());
    }

    match cmd.spawn() {
        Ok(child) => {
            append_host_log(&format!("Node daemon started (PID={}).", child.id()));
            let state = app.state::<DaemonState>();
            let mut guard = match state.child.lock() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            *guard = Some(child);
        }
        Err(err) => {
            append_host_log(&format!("Failed to spawn Node daemon: {err}"));
        }
    }
}

fn stop_node_daemon(app: &AppHandle) {
    let child_opt = {
        let state = app.state::<DaemonState>();
        let mut guard = match state.child.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.take()
    };

    if let Some(mut child) = child_opt {
        let pid = child.id();
        append_host_log(&format!("Stopping Node daemon (PID={pid})."));

        #[cfg(windows)]
        {
            let mut tk = Command::new("taskkill");
            tk.args(["/PID", &pid.to_string(), "/T", "/F"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW);
            if let Ok(mut tk_child) = tk.spawn() {
                let _ = tk_child.wait();
            }
        }

        let _ = child.kill();
        let _ = child.wait();
    }
}

fn restore_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn setup_global_shortcut(app: &AppHandle) {
    let wakeup_shortcut = Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::KeyD);
    let plugin_result = app.plugin(
        tauri_plugin_global_shortcut::Builder::new()
            .with_handler(move |app_handle, shortcut, event| {
                if shortcut == &wakeup_shortcut && event.state() == ShortcutState::Pressed {
                    restore_main_window(app_handle);
                }
            })
            .build(),
    );

    if let Err(err) = plugin_result {
        append_host_log(&format!(
            "Failed to initialize global shortcut plugin: {err}"
        ));
        return;
    }

    if let Err(err) = app.global_shortcut().register(wakeup_shortcut) {
        append_host_log(&format!(
            "Failed to register Alt+Shift+D global shortcut: {err}"
        ));
    } else {
        append_host_log("Registered global shortcut: Alt+Shift+D");
    }
}

fn trigger_sync_now() {
    std::thread::spawn(|| {
        let addr = SocketAddr::from(([127, 0, 0, 1], LOCAL_DAEMON_PORT));
        let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_secs(2)) else {
            return;
        };
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));

        let request = b"POST /api/local/sync-now HTTP/1.1\r\nHost: 127.0.0.1:43821\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
        if stream.write_all(request).is_ok() {
            let _ = stream.flush();
            let mut buf = [0u8; 512];
            let _ = stream.read(&mut buf);
        }
    });
}

fn open_drop_folder() {
    let drop_dir = resolve_drop_dir();
    let _ = fs::create_dir_all(&drop_dir);

    #[cfg(windows)]
    {
        let _ = Command::new("explorer.exe").arg(&drop_dir).spawn();
    }
    #[cfg(not(windows))]
    {
        let _ = drop_dir;
    }
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let open_item = MenuItem::with_id(app, "open", "打开桌面直传", true, None::<&str>)?;
    let sync_item = MenuItem::with_id(app, "sync", "立即同步", true, None::<&str>)?;
    let folder_item = MenuItem::with_id(app, "folder", "打开桌面文件目录", true, None::<&str>)?;

    let initial_autostart = app.autolaunch().is_enabled().unwrap_or(false);
    let autostart_item = CheckMenuItem::with_id(
        app,
        "autostart",
        "开机自启",
        true,
        initial_autostart,
        None::<&str>,
    )?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &open_item,
            &sync_item,
            &folder_item,
            &autostart_item,
            &separator,
            &quit_item,
        ],
    )?;

    let autostart_item_for_menu = autostart_item.clone();

    let mut tray_builder = TrayIconBuilder::with_id("main")
        .menu(&menu)
        .tooltip("桌面直传 — Desktop Drop")
        .show_menu_on_left_click(false)
        .on_menu_event(move |app_handle, event| match event.id().as_ref() {
            "open" => restore_main_window(app_handle),
            "sync" => trigger_sync_now(),
            "folder" => open_drop_folder(),
            "autostart" => {
                let autolaunch = app_handle.autolaunch();
                let currently_enabled = autolaunch.is_enabled().unwrap_or(false);
                let toggle_result = if currently_enabled {
                    autolaunch.disable()
                } else {
                    autolaunch.enable()
                };
                if let Err(err) = toggle_result {
                    append_host_log(&format!("Failed to toggle autostart: {err}"));
                }
                let actual_enabled = autolaunch.is_enabled().unwrap_or(currently_enabled);
                let _ = autostart_item_for_menu.set_checked(actual_enabled);
            }
            "quit" => {
                stop_node_daemon(app_handle);
                app_handle.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                restore_main_window(tray.app_handle());
            }
            _ => {}
        });

    if let Some(icon) = app.default_window_icon() {
        tray_builder = tray_builder.icon(icon.clone());
    }

    let _tray = tray_builder.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            restore_main_window(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None,
        ))
        .manage(DaemonState::default())
        .setup(|app| {
            let handle = app.handle();
            spawn_node_daemon(handle);
            setup_tray(handle)?;
            setup_global_shortcut(handle);
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Desktop Drop application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            stop_node_daemon(app_handle);
        }
    });
}
