#![cfg(target_os = "linux")]
use openshell_local::{Event, Shell, Size, Terminals};
use std::{sync::mpsc, time::Duration};
use uuid::Uuid;

#[test]
fn local_pty_resize_output_and_exit() {
    let terminals = Terminals::default();
    let id = Uuid::new_v4();
    let (tx, rx) = mpsc::channel();
    terminals
        .start(id, Shell::Bash, Size { rows: 24, cols: 80 }, move |event| {
            tx.send(event).is_ok()
        })
        .unwrap();
    terminals.resize(id, Size { rows: 35, cols: 96 }).unwrap();
    terminals.input(id, b"stty size; exit 7\n").unwrap();
    let mut text = Vec::new();
    loop {
        match rx.recv_timeout(Duration::from_secs(5)).unwrap() {
            Event::Output { sequence, bytes } => {
                text.extend(bytes);
                terminals.ack(id, sequence);
            }
            Event::Closed { code } => {
                assert_eq!(code, Some(7));
                break;
            }
            Event::Error => panic!("stream failed"),
        }
    }
    assert!(String::from_utf8_lossy(&text).contains("35 96"));
}

#[test]
fn shutdown_ends_sessions_waiting_for_ack() {
    let terminals = Terminals::default();
    let (tx, rx) = mpsc::channel();
    let id = Uuid::new_v4();
    terminals
        .start(id, Shell::Bash, Size { rows: 24, cols: 80 }, move |event| {
            tx.send(event).is_ok()
        })
        .unwrap();
    terminals.input(id, b"echo ready\n").unwrap();
    assert!(matches!(
        rx.recv_timeout(Duration::from_secs(5)),
        Ok(Event::Output { .. })
    ));
    terminals.shutdown();
    assert!(terminals.input(id, b"x").is_err());
    assert!(matches!(
        rx.recv_timeout(Duration::from_secs(5)),
        Ok(Event::Closed { .. })
    ));
}

#[test]
fn close_and_reject_invalid_requests() {
    let terminals = Terminals::default();
    let id = Uuid::new_v4();
    let size = Size { rows: 24, cols: 80 };
    assert!(terminals.start(id, Shell::Cmd, size, |_| true).is_err());
    terminals.start(id, Shell::Bash, size, |_| true).unwrap();
    assert!(terminals.start(id, Shell::Bash, size, |_| true).is_err());
    assert!(terminals.input(id, &[0; 16385]).is_err());
    assert!(terminals.resize(id, Size { rows: 0, cols: 80 }).is_err());
    terminals.close(id).unwrap();
    assert!(terminals.input(id, b"x").is_err());
    terminals.close(id).unwrap();
}
