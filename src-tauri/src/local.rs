use openshell_local::{Event, Shell, Size, Terminals};
use tauri::{ipc::Channel, State};
use uuid::Uuid;

#[tauri::command]
pub async fn local_start(
    state: State<'_, Terminals>,
    id: Uuid,
    shell: Shell,
    size: Size,
    on_event: Channel<Event>,
) -> Result<(), &'static str> {
    let terminals = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        terminals.start(id, shell, size, move |event| on_event.send(event).is_ok())
    })
    .await
    .map_err(|_| "无法启动本地终端")?
}

#[tauri::command]
pub async fn local_input(
    state: State<'_, Terminals>,
    id: Uuid,
    bytes: Vec<u8>,
) -> Result<(), &'static str> {
    let terminals = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || terminals.input(id, &bytes))
        .await
        .map_err(|_| "无法发送本地输入")?
}

#[tauri::command]
pub async fn local_resize(
    state: State<'_, Terminals>,
    id: Uuid,
    size: Size,
) -> Result<(), &'static str> {
    let terminals = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || terminals.resize(id, size))
        .await
        .map_err(|_| "无法调整本地终端")?
}

#[tauri::command]
pub fn local_ack(state: State<'_, Terminals>, id: Uuid, sequence: u32) {
    state.ack(id, sequence);
}

#[tauri::command]
pub async fn local_close(state: State<'_, Terminals>, id: Uuid) -> Result<(), &'static str> {
    let terminals = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || terminals.close(id))
        .await
        .map_err(|_| "无法关闭本地终端")?
}
