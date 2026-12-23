use crate::{
    bridge::Sessions,
    operations::{Lane, LeaseError},
};
use openshell_diagnostics::{DiagnosticTarget, Diagnostics, TraceHop};
use openshell_monitor::{MonitorError, MonitorErrorKind as ErrorKind, Request, Response};
use serde::{Deserialize, Serialize};
use tauri::{ipc::Channel, State};
use uuid::Uuid;

#[tauri::command]
pub(crate) async fn monitor_collect(
    sessions: State<'_, Sessions>,
    id: Uuid,
    operation_id: Uuid,
    request: Request,
) -> Result<Response, MonitorError> {
    let live = sessions.active(id).ok_or_else(disconnected)?;
    let lease = sessions
        .operations()
        .acquire(
            id,
            operation_id,
            Lane::Remote,
            &live.endpoint,
            &live.stopped,
        )
        .map_err(lease_error)?;
    let result = live
        .monitor
        .collect(request, lease.cancel.cancelled())
        .await;
    if live.stopped.is_cancelled() {
        return Err(disconnected());
    }
    result
}

#[tauri::command]
pub(crate) fn monitor_cancel(sessions: State<'_, Sessions>, id: Uuid, operation_id: Uuid) {
    sessions.operations().cancel(id, operation_id);
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DiagnosticRequest {
    Check,
    Ping,
    Trace,
}

#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum DiagnosticResult {
    Check(openshell_diagnostics::CheckResult),
    Ping(openshell_diagnostics::PingResult),
    Trace(openshell_diagnostics::TraceResult),
}

#[tauri::command]
pub(crate) async fn diagnostic_run(
    sessions: State<'_, Sessions>,
    diagnostics: State<'_, Diagnostics>,
    id: Uuid,
    operation_id: Uuid,
    request: DiagnosticRequest,
    on_hop: Channel<TraceHop>,
) -> Result<DiagnosticResult, MonitorError> {
    let live = sessions.active(id).ok_or_else(disconnected)?;
    if !live.path.is_direct() {
        return Err(MonitorError::new(
            ErrorKind::InvalidRequest,
            "此会话经代理或跳板连接，不从本机直接探测目标。",
        ));
    }
    let target = DiagnosticTarget::new(&live.endpoint.host, live.endpoint.port).map_err(|_| {
        MonitorError::new(ErrorKind::InvalidRequest, "当前地址不支持本机网络诊断。")
    })?;
    let lease = sessions
        .operations()
        .acquire(id, operation_id, Lane::Local, &live.endpoint, &live.stopped)
        .map_err(lease_error)?;
    let result = match request {
        DiagnosticRequest::Check => {
            DiagnosticResult::Check(diagnostics.check(&target, &lease.cancel).await)
        }
        DiagnosticRequest::Ping => {
            DiagnosticResult::Ping(diagnostics.ping(&target, &lease.cancel).await)
        }
        DiagnosticRequest::Trace => DiagnosticResult::Trace(
            diagnostics
                .trace(&target, &lease.cancel, |hop| on_hop.send(hop).is_ok())
                .await,
        ),
    };
    if live.stopped.is_cancelled() {
        return Err(disconnected());
    }
    Ok(result)
}

fn disconnected() -> MonitorError {
    MonitorError::new(ErrorKind::Disconnected, "SSH 会话未连接或已经结束。")
}

fn lease_error(error: LeaseError) -> MonitorError {
    match error {
        LeaseError::Busy => MonitorError::new(ErrorKind::Busy, "已有同类操作正在运行。"),
        LeaseError::RateLimited => {
            MonitorError::new(ErrorKind::Busy, "采集请求过于频繁，请稍后再试。")
        }
        LeaseError::Cancelled => MonitorError::new(ErrorKind::Cancelled, "请求已取消。"),
        LeaseError::Disconnected => disconnected(),
    }
}
