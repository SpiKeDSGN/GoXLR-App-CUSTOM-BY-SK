#![allow(unexpected_cfgs)]
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use anyhow::{Result, bail};
use std::ffi::OsStr;
use std::path::PathBuf;

use goxlr_ipc::client::Client;
use goxlr_ipc::clients::ipc::ipc_client::IPCClient;
use goxlr_ipc::clients::ipc::ipc_socket::Socket;
use goxlr_ipc::{DaemonCommand, DaemonRequest, DaemonResponse};
use interprocess::local_socket::tokio::prelude::LocalSocketStream;
use interprocess::local_socket::traits::tokio::Stream;
use interprocess::local_socket::{GenericFilePath, GenericNamespaced, ToFsName, ToNsName};
use which::which;

static SOCKET_PATH: &str = "/tmp/goxlr.socket";
static NAMED_PIPE: &str = "@goxlr.socket";
static DAEMON_NAME: &str = "goxlr-daemon";

#[tokio::main]
async fn main() -> Result<()> {
    #[cfg(all(windows, sk_portable))]
    {
        portable::run().await
    }
    #[cfg(not(all(windows, sk_portable)))]
    {
        standard().await
    }
}

#[allow(dead_code)]
async fn standard() -> Result<()> {
    // First thing to do, is check to see if the Daemon is running..
    if !is_daemon_running() {
        launch_daemon()?;
    }

    open_ui().await?;
    Ok(())
}

async fn get_connection() -> Result<LocalSocketStream> {
    let path = if cfg!(windows) {
        NAMED_PIPE.to_ns_name::<GenericNamespaced>()
    } else {
        SOCKET_PATH.to_fs_name::<GenericFilePath>()
    };

    let path = match path {
        Ok(path) => path,
        Err(e) => {
            bail!("Unable to Process Path {}", e);
        }
    };

    LocalSocketStream::connect(path)
        .await
        .map_err(anyhow::Error::msg)
}

#[cfg(unix)]
fn launch_daemon() -> Result<()> {
    use nix::unistd::execve;
    use std::env;
    use std::ffi::CString;

    if let Some(path) = locate_daemon_binary() {
        // Use execve to replace this process with the daemon..
        let c_path = CString::new(path.to_string_lossy().as_bytes())?;
        let c_daemon = CString::new(get_daemon_binary_name())?;
        let c_start_ui = CString::new("--start-ui")?;

        // TO-CONSIDER: Pass all env::args() through to the daemon?
        let c_params = vec![c_daemon, c_start_ui];

        // Copy all environment variables for this into the new process..
        let mut c_env = vec![];
        for (key, value) in env::vars() {
            c_env.push(CString::new(format!("{key}={value}"))?);
        }

        execve::<CString, CString>(&c_path, c_params.as_slice(), c_env.as_slice())?;
    }
    bail!("Unable to Locate GoXLR Daemon Binary");
}

fn is_daemon_running() -> bool {
    use sysinfo::{ProcessRefreshKind, RefreshKind, System};

    let process_refresh_kind = ProcessRefreshKind::everything().without_tasks();
    let refresh_kind = RefreshKind::nothing().with_processes(process_refresh_kind);
    let system = System::new_with_specifics(refresh_kind);

    let binding = get_daemon_binary_name();
    let processes = system.processes_by_exact_name(OsStr::new(&binding));

    processes.count() > 0
}

#[cfg(windows)]
fn launch_daemon() -> Result<()> {
    use std::process::{Command, Stdio, exit};

    // Ok, try a simple spawn and exit..
    if let Some(path) = locate_daemon_binary() {
        let mut command = Command::new(&path);
        command.arg("--start-ui");
        command.stdin(Stdio::null());
        command.stdout(Stdio::null());
        command.stderr(Stdio::null());

        if let Some(parent) = path.parent() {
            command.current_dir(parent);
        }

        command.spawn().expect("Unable to Launch Child Process");
        exit(0);
    }

    bail!("Unable to Locate GoXLR Daemon Binary");
}

async fn open_ui() -> Result<()> {
    // We kinda have to hope for the best here..
    let mut usable_connection = None;

    if let Ok(connection) = get_connection().await {
        usable_connection.replace(connection);
    }

    if let Some(connection) = usable_connection {
        let socket: Socket<DaemonResponse, DaemonRequest> = Socket::new(connection);
        let mut client = IPCClient::new(socket);
        client
            .send(DaemonRequest::Daemon(DaemonCommand::Activate))
            .await?;
        return Ok(());
    }
    bail!("Unable to make a connection with the Daemon");
}

fn locate_daemon_binary() -> Option<PathBuf> {
    let mut binary_path = None;
    let bin_name = get_daemon_binary_name();

    // There are three possible places to check for this, the CWD, the binary WD, and $PATH
    let cwd = std::env::current_dir().unwrap().join(bin_name.clone());
    if cwd.exists() {
        binary_path.replace(cwd);
    }

    if binary_path.is_none()
        && let Some(parent) = std::env::current_exe().unwrap().parent()
    {
        let bin = parent.join(bin_name.clone());
        if bin.exists() {
            binary_path.replace(bin);
        }
    }

    if binary_path.is_none() {
        // Try and locate the binary on $PATH
        if let Ok(path) = which(bin_name) {
            binary_path.replace(path);
        }
    }

    binary_path
}

fn get_daemon_binary_name() -> String {
    if cfg!(windows) {
        format!("{DAEMON_NAME}.exe")
    } else {
        String::from(DAEMON_NAME)
    }
}


/* ---------------------------------------------------------------------------------------------
 * CUSTOM BY SK — portable single-file mode
 * ------------------------------------------------------------------------------------------- */
#[cfg(all(windows, sk_portable))]
mod portable {
    use super::*;
    use std::fs;
    use std::path::Path;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};
    use sysinfo::{ProcessRefreshKind, RefreshKind, System};
    use windows::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW};
    use windows::core::{HSTRING, w};

    macro_rules! packed {
        ($name:literal) => {
            ($name, include_bytes!(concat!(env!("SK_BIN_DIR"), "/", $name)) as &[u8])
        };
    }

    const FILES: &[(&str, &[u8])] = &[
        packed!("goxlr-daemon.exe"),
        packed!("goxlr-utility-ui.exe"),
        packed!("goxlr-client.exe"),
        packed!("SAAPI64.dll"),
        packed!("nvdaControllerClient64.dll"),
    ];
    const BUILD_ID: &str = env!("SK_BUILD_ID");

    fn error_box(message: &str) {
        let message = HSTRING::from(message);
        unsafe {
            MessageBoxW(None, &message, w!("GoXLR App - CUSTOM BY SK"), MB_OK | MB_ICONERROR);
        }
    }

    fn app_dir() -> Result<PathBuf> {
        let base = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("TEMP").map(PathBuf::from))
            .ok_or_else(|| anyhow::anyhow!("LOCALAPPDATA not set"))?;
        Ok(base.join("GoXLR App - CUSTOM BY SK").join(BUILD_ID))
    }

    /// Unpack every file whose size on disk differs (first run, or a damaged copy).
    fn unpack(dir: &Path) -> Result<()> {
        fs::create_dir_all(dir)?;
        for (name, bytes) in FILES {
            let target = dir.join(name);
            let same = fs::metadata(&target).map(|m| m.len() == bytes.len() as u64).unwrap_or(false);
            if !same {
                let tmp = dir.join(format!("{name}.tmp"));
                fs::write(&tmp, bytes)?;
                let _ = fs::remove_file(&target);
                fs::rename(&tmp, &target)?;
            }
        }

        // Tidy up older unpacked versions (ignore anything still in use)
        if let Some(parent) = dir.parent()
            && let Ok(entries) = fs::read_dir(parent)
        {
            for entry in entries.flatten() {
                if entry.path() != dir && entry.path().is_dir() {
                    let _ = fs::remove_dir_all(entry.path());
                }
            }
        }
        Ok(())
    }

    /// Paths of every goxlr-daemon.exe currently running.
    fn running_daemons() -> Vec<PathBuf> {
        let kind = RefreshKind::nothing().with_processes(ProcessRefreshKind::everything().without_tasks());
        let system = System::new_with_specifics(kind);
        system
            .processes_by_exact_name(OsStr::new("goxlr-daemon.exe"))
            .filter_map(|p| p.exe().map(|e| e.to_path_buf()))
            .collect()
    }

    async fn send(command: DaemonCommand) -> Result<()> {
        let connection = get_connection().await?;
        let socket: Socket<DaemonResponse, DaemonRequest> = Socket::new(connection);
        let mut client = IPCClient::new(socket);
        client.send(DaemonRequest::Daemon(command)).await?;
        Ok(())
    }

    pub async fn run() -> Result<()> {
        let dir = match app_dir() {
            Ok(dir) => dir,
            Err(e) => {
                error_box(&format!("Impossibile preparare l'app: {e}"));
                return Ok(());
            }
        };
        let daemon = dir.join("goxlr-daemon.exe");

        let running = running_daemons();
        if running.iter().any(|p| p == &daemon) {
            // Already running from this very build: just bring the window up.
            let _ = send(DaemonCommand::Activate).await;
            return Ok(());
        }

        if !running.is_empty() {
            // Another copy (an installed version, or an older portable one) is running.
            // Ask it to stop politely so it saves its state, then take over.
            let _ = send(DaemonCommand::StopDaemon).await;
            let start = Instant::now();
            while !running_daemons().is_empty() && start.elapsed() < Duration::from_secs(10) {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        }

        if let Err(e) = unpack(&dir) {
            error_box(&format!("Impossibile estrarre l'app in {}:\n{e}", dir.display()));
            return Ok(());
        }

        let spawned = Command::new(&daemon)
            .arg("--start-ui")
            .current_dir(&dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        if let Err(e) = spawned {
            error_box(&format!("Impossibile avviare l'app: {e}"));
        }
        Ok(())
    }
}
