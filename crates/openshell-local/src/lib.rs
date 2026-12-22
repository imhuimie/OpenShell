use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::PathBuf,
    sync::{mpsc, Arc, Mutex},
    thread,
    time::Duration,
};
use uuid::Uuid;

type Result<T> = std::result::Result<T, &'static str>;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Shell {
    Bash,
    Zsh,
    Powershell,
    Cmd,
    Wsl,
    GitBash,
}

impl Shell {
    fn path(self) -> Option<PathBuf> {
        #[cfg(windows)]
        let path = match self {
            Self::GitBash => {
                PathBuf::from(std::env::var_os("ProgramFiles")?).join(r"Git\bin\bash.exe")
            }
            _ => PathBuf::from(std::env::var_os("SystemRoot")?)
                .join("System32")
                .join(match self {
                    Self::Powershell => r"WindowsPowerShell\v1.0\powershell.exe",
                    Self::Cmd => "cmd.exe",
                    Self::Wsl => "wsl.exe",
                    _ => return None,
                }),
        };
        #[cfg(unix)]
        let path = PathBuf::from(match self {
            Self::Bash => "/bin/bash",
            Self::Zsh => "/bin/zsh",
            _ => return None,
        });
        (path.is_absolute() && path.is_file()).then_some(path)
    }
}

#[derive(Clone, Copy, Deserialize)]
pub struct Size {
    pub rows: u16,
    pub cols: u16,
}
impl Size {
    fn checked(self) -> Result<PtySize> {
        if !(1..=1000).contains(&self.rows) || !(1..=1000).contains(&self.cols) {
            return Err("无效终端尺寸");
        }
        Ok(PtySize {
            rows: self.rows,
            cols: self.cols,
            pixel_width: 0,
            pixel_height: 0,
        })
    }
}

#[derive(Serialize, Debug)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Event {
    Output { sequence: u32, bytes: Vec<u8> },
    Closed { code: Option<u32> },
    Error,
}

struct Session {
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    child: Mutex<Box<dyn Child + Send + Sync>>,
    writer: Mutex<Box<dyn Write + Send>>,
    ack: mpsc::SyncSender<u32>,
}
impl Session {
    fn end(&self) -> Result<()> {
        let mut child = self.child.lock().unwrap();
        if child.try_wait().ok().flatten().is_none()
            && child.kill().is_err()
            && child.try_wait().ok().flatten().is_none()
        {
            return Err("未能结束本地进程，请重试关闭。");
        }
        let _ = self.ack.try_send(0);
        Ok(())
    }
}

#[derive(Clone, Default)]
pub struct Terminals(Arc<Mutex<HashMap<Uuid, Arc<Session>>>>);
impl Terminals {
    fn session(&self, id: Uuid) -> Result<Arc<Session>> {
        self.0
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .ok_or("本地终端已结束")
    }
    pub fn start(
        &self,
        id: Uuid,
        shell: Shell,
        size: Size,
        send: impl Fn(Event) -> bool + Send + Sync + 'static,
    ) -> Result<()> {
        let mut sessions = self.0.lock().unwrap();
        if sessions.len() >= 16 || sessions.contains_key(&id) {
            return Err("本地终端已满或标签重复");
        }
        let mut command =
            CommandBuilder::new(shell.path().ok_or("未找到所选 Shell，请检查安装位置。")?);
        command.env("TERM", "xterm-256color");
        command.cwd(std::env::home_dir().ok_or("无法确定主目录")?);
        let pty = native_pty_system()
            .openpty(size.checked()?)
            .map_err(|_| "无法创建本地终端")?;
        let mut reader = pty
            .master
            .try_clone_reader()
            .map_err(|_| "无法读取本地终端")?;
        let writer = pty.master.take_writer().map_err(|_| "无法写入本地终端")?;
        let child = pty
            .slave
            .spawn_command(command)
            .map_err(|_| "无法启动所选 Shell")?;
        drop(pty.slave);
        let (ack, received) = mpsc::sync_channel(1);
        let session = Arc::new(Session {
            master: Mutex::new(Some(pty.master)),
            child: Mutex::new(child),
            writer: Mutex::new(writer),
            ack,
        });
        sessions.insert(id, session.clone());
        let registry = self.clone();
        let stream = Arc::downgrade(&session);
        let (finished, drained) = mpsc::channel();
        let notify = Arc::new(send);
        let send = notify.clone();
        thread::spawn(move || {
            let mut buffer = [0; 16384];
            for sequence in 1..=u32::MAX {
                let count = match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(n) => n,
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                };
                let sent = send(Event::Output {
                    sequence,
                    bytes: buffer[..count].to_vec(),
                });
                match sent.then(|| received.recv_timeout(Duration::from_secs(30))) {
                    Some(Ok(0)) => break,
                    Some(Ok(n)) if n == sequence => (),
                    _ => {
                        if let Some(session) = stream.upgrade() {
                            let _ = session.end();
                        }
                        let _ = finished.send(false);
                        return;
                    }
                }
            }
            let _ = finished.send(true);
        });
        thread::spawn(move || {
            let code = loop {
                match session.child.lock().unwrap().try_wait() {
                    Ok(Some(status)) => break Some(status.exit_code()),
                    Err(_) => break None,
                    Ok(None) => (),
                }
                thread::sleep(Duration::from_millis(100));
            };
            session.master.lock().unwrap().take();
            if drained.recv_timeout(Duration::from_secs(30)) == Ok(true) {
                notify(Event::Closed { code });
            } else {
                notify(Event::Error);
            }
            let mut sessions = registry.0.lock().unwrap();
            if sessions
                .get(&id)
                .is_some_and(|current| Arc::ptr_eq(current, &session))
            {
                sessions.remove(&id);
            }
        });
        Ok(())
    }
    pub fn input(&self, id: Uuid, bytes: &[u8]) -> Result<()> {
        if bytes.len() > 16384 {
            return Err("输入过长");
        }
        self.session(id)?
            .writer
            .lock()
            .unwrap()
            .write_all(bytes)
            .map_err(|_| "无法写入本地终端")
    }
    pub fn resize(&self, id: Uuid, size: Size) -> Result<()> {
        self.session(id)?
            .master
            .lock()
            .unwrap()
            .as_ref()
            .ok_or("终端已结束")?
            .resize(size.checked()?)
            .map_err(|_| "调整终端尺寸失败")
    }
    pub fn ack(&self, id: Uuid, sequence: u32) {
        if let Ok(session) = self.session(id) {
            let _ = session.ack.try_send(sequence);
        }
    }
    pub fn close(&self, id: Uuid) -> Result<()> {
        if let Ok(session) = self.session(id) {
            session.end()?;
            self.0.lock().unwrap().remove(&id);
        }
        Ok(())
    }
    pub fn shutdown(&self) {
        let sessions = std::mem::take(&mut *self.0.lock().unwrap());
        for session in sessions.values() {
            let _ = session.end();
        }
    }
}
