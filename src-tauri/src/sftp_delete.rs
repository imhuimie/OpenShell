use crate::{
    sftp::{local_io, with_file_endpoint, Connections, CopyEndpoint, Location},
    sftp_local::{DeleteIdentity, DeleteSnapshot as LocalSnapshot, LocalRoots, LocalWriteDir},
};
use openshell_ssh::sftp::{self, DeleteSnapshot as RemoteSnapshot, EntryKind};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::State;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const MAX_DEPTH: usize = 32;
const MAX_ENTRIES: usize = 2_000;
const MAX_PATH_BYTES: usize = 4_096;
const MAX_PLANS: usize = 4;
const PLAN_LIFETIME: Duration = Duration::from_secs(120);
const CHANGED: &str = "文件夹或所选条目已变化，未开始删除；请重新预览。";
const EXPIRED: &str = "删除预览已过期、已使用或不存在；请重新预览。";
const CLOSED: &str = "文件夹授权或连接已关闭。";
const INCOMPLETE: &str = "目录内容不完整，无法安全地删除整个目录；请选择更小的范围。";
const TOO_LARGE: &str = "所选文件夹过深或条目过多；请选择更小的范围。";

#[derive(Default)]
pub(crate) struct DeletePlans(Mutex<HashMap<Uuid, Plan>>);

struct Plan {
    location: Location,
    names: Vec<String>,
    tree: Tree,
    closed: CancellationToken,
    expires: Instant,
}

impl DeletePlans {
    fn store(&self, plan: Plan) -> Uuid {
        let mut plans = self.0.lock().unwrap();
        plans.retain(|_, plan| plan.expires > Instant::now() && !plan.closed.is_cancelled());
        if plans.len() >= MAX_PLANS {
            let oldest = *plans.iter().min_by_key(|(_, plan)| plan.expires).unwrap().0;
            plans.remove(&oldest);
        }
        let id = Uuid::new_v4();
        plans.insert(id, plan);
        id
    }

    fn take(&self, id: Uuid) -> Result<Plan, String> {
        self.0
            .lock()
            .unwrap()
            .remove(&id)
            .filter(|plan| plan.expires > Instant::now() && !plan.closed.is_cancelled())
            .ok_or_else(|| EXPIRED.into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeletePreview {
    plan_id: Uuid,
    files: usize,
    directories: usize,
}

#[derive(Debug, Serialize)]
pub(crate) struct DeleteResult {
    deleted: usize,
    total: usize,
    failure: Option<DeleteFailure>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeleteFailure {
    path: String,
    message: String,
    outcome_unknown: bool,
}

#[derive(Debug, Default, PartialEq, Eq)]
struct Tree {
    pane: Option<DeleteIdentity>,
    entries: Vec<Node>,
    directories: usize,
}

#[derive(Debug, PartialEq, Eq)]
struct Node {
    parent_path: Arc<str>,
    parent_identity: Option<DeleteIdentity>,
    name: String,
    snapshot: Snapshot,
}

#[derive(Debug, PartialEq, Eq)]
enum Snapshot {
    Local(LocalSnapshot),
    Remote(RemoteSnapshot),
}

impl Snapshot {
    fn kind(&self) -> EntryKind {
        match self {
            Self::Local(snapshot) => snapshot.kind,
            Self::Remote(snapshot) => snapshot.kind,
        }
    }
}

#[tauri::command]
pub(crate) async fn sftp_preview_delete_tree(
    state: State<'_, Connections>,
    locals: State<'_, LocalRoots>,
    plans: State<'_, DeletePlans>,
    location: Location,
    mut names: Vec<String>,
) -> Result<DeletePreview, String> {
    prepare_selection(&location.path, &mut names)?;
    let plan = with_file_endpoint(&state, &locals, &location, async |endpoint, closed| {
        if endpoint.path() != location.path {
            return Err(CHANGED.into());
        }
        let tree = scan(&endpoint, &names, &closed, Instant::now() + PLAN_LIFETIME).await?;
        Ok(Plan {
            location: location.clone(),
            names,
            tree,
            closed,
            expires: Instant::now() + PLAN_LIFETIME,
        })
    })
    .await?;
    let directories = plan.tree.directories;
    let files = plan.tree.entries.len() - directories;
    let plan_id = plans.store(plan);
    Ok(DeletePreview {
        plan_id,
        files,
        directories,
    })
}

#[tauri::command]
pub(crate) async fn sftp_execute_delete_tree(
    state: State<'_, Connections>,
    locals: State<'_, LocalRoots>,
    plans: State<'_, DeletePlans>,
    plan_id: Uuid,
) -> Result<DeleteResult, String> {
    let plan = plans.take(plan_id)?;
    with_file_endpoint(&state, &locals, &plan.location, async |endpoint, closed| {
        if endpoint.path() != plan.location.path {
            return Err(CHANGED.into());
        }
        execute(&endpoint, &plan, &closed).await
    })
    .await
}

fn prepare_selection(path: &str, names: &mut [String]) -> Result<(), String> {
    if path.is_empty() || path.len() > MAX_PATH_BYTES || names.is_empty() {
        return Err("请选择文件栏内的普通文件或文件夹。".into());
    }
    if names.len() > MAX_ENTRIES {
        return Err(TOO_LARGE.into());
    }
    for name in &*names {
        if name.len() > MAX_PATH_BYTES
            || matches!(name.as_str(), "" | "." | "..")
            || name.contains(['/', '\\', ':'])
            || name.chars().any(char::is_control)
        {
            return Err("所选条目名称无效，不能删除根目录。".into());
        }
    }
    names.sort_unstable();
    if names.windows(2).any(|pair| pair[0] == pair[1]) {
        return Err("所选条目重复。".into());
    }
    Ok(())
}

fn check_scan(closed: &CancellationToken, deadline: Instant) -> Result<(), String> {
    if closed.is_cancelled() {
        return Err(CLOSED.into());
    }
    if Instant::now() >= deadline {
        return Err(EXPIRED.into());
    }
    Ok(())
}

async fn scan(
    endpoint: &CopyEndpoint,
    names: &[String],
    closed: &CancellationToken,
    deadline: Instant,
) -> Result<Tree, String> {
    let pane = match endpoint {
        CopyEndpoint::Local { dir, .. } => {
            let dir = dir.clone();
            Some(local_io(move || dir.delete_directory_identity()).await?)
        }
        CopyEndpoint::Remote { client, path, .. } => {
            client.check_delete_directory(path).await?;
            None
        }
    };
    let mut scan = Scan {
        tree: Tree {
            pane,
            ..Tree::default()
        },
        count: 0,
        directories_seen: pane.into_iter().collect(),
        closed,
        deadline,
    };
    scan.visit(endpoint, pane, names, 1).await?;
    check_scan(closed, deadline)?;
    Ok(scan.tree)
}

struct Scan<'a> {
    tree: Tree,
    count: usize,
    directories_seen: HashSet<DeleteIdentity>,
    closed: &'a CancellationToken,
    deadline: Instant,
}

impl Scan<'_> {
    fn visit<'a>(
        &'a mut self,
        parent: &'a CopyEndpoint,
        parent_identity: Option<DeleteIdentity>,
        names: &'a [String],
        depth: usize,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>> {
        Box::pin(async move {
            let parent_path: Arc<str> = parent.path().into();
            for name in names {
                check_scan(self.closed, self.deadline)?;
                if depth > MAX_DEPTH || self.count == MAX_ENTRIES {
                    return Err(TOO_LARGE.into());
                }
                self.count += 1;
                let snapshot = match parent {
                    CopyEndpoint::Local { dir, .. } => {
                        let (dir, name) = (dir.clone(), name.clone());
                        let snapshot = local_io(move || dir.delete_snapshot(&name)).await?;
                        if !snapshot.identity.same_volume(parent_identity.unwrap()) {
                            return Err("不能递归删除跨文件系统的条目。".into());
                        }
                        if snapshot.kind == EntryKind::Directory
                            && !self.directories_seen.insert(snapshot.identity)
                        {
                            return Err("不能递归删除重复或循环的目录。".into());
                        }
                        Snapshot::Local(snapshot)
                    }
                    CopyEndpoint::Remote { client, path, .. } => {
                        Snapshot::Remote(client.delete_snapshot(path, name).await?)
                    }
                };
                if snapshot.kind() == EntryKind::Directory {
                    self.tree.directories += 1;
                    let (child, identity, children, truncated) = match (parent, &snapshot) {
                        (CopyEndpoint::Local { root, dir }, Snapshot::Local(snapshot)) => {
                            let (dir, name, identity) =
                                (dir.clone(), name.clone(), snapshot.identity);
                            let (dir, children, truncated) = local_io(move || {
                                let child = dir.child_directory(&name)?;
                                if child.delete_directory_identity()? != identity {
                                    return Err(CHANGED.into());
                                }
                                let (items, truncated) = child.list_entries()?;
                                Ok((
                                    child,
                                    items.into_iter().map(|item| item.name).collect(),
                                    truncated,
                                ))
                            })
                            .await?;
                            (
                                CopyEndpoint::Local {
                                    root: root.clone(),
                                    dir: Arc::new(dir),
                                },
                                Some(identity),
                                children,
                                truncated,
                            )
                        }
                        (CopyEndpoint::Remote { client, path, id }, Snapshot::Remote(_)) => {
                            let path = sftp::child_path(path, name)?;
                            let listing = client.list_delete_directory(&path).await?;
                            (
                                CopyEndpoint::Remote {
                                    client: client.clone(),
                                    path,
                                    id: *id,
                                },
                                None,
                                listing
                                    .entries
                                    .into_iter()
                                    .map(|entry| entry.name)
                                    .collect::<Vec<_>>(),
                                listing.truncated,
                            )
                        }
                        _ => unreachable!("snapshot endpoint kind"),
                    };
                    if truncated {
                        return Err(INCOMPLETE.into());
                    }
                    if children.len() > MAX_ENTRIES - self.count {
                        return Err(TOO_LARGE.into());
                    }
                    if !children.is_empty() {
                        self.visit(&child, identity, &children, depth + 1).await?;
                    }
                }
                self.tree.entries.push(Node {
                    parent_path: parent_path.clone(),
                    parent_identity,
                    name: name.clone(),
                    snapshot,
                });
            }
            Ok(())
        })
    }
}

async fn execute(
    endpoint: &CopyEndpoint,
    plan: &Plan,
    closed: &CancellationToken,
) -> Result<DeleteResult, String> {
    check_scan(&plan.closed, plan.expires)?;
    let current = scan(endpoint, &plan.names, closed, plan.expires)
        .await
        .map_err(|reason| format!("{CHANGED} {reason}"))?;
    if current != plan.tree {
        return Err(CHANGED.into());
    }
    check_scan(&plan.closed, plan.expires)?;
    Ok(remove_tree(endpoint, &plan.tree, closed).await)
}

async fn remove_tree(
    endpoint: &CopyEndpoint,
    tree: &Tree,
    closed: &CancellationToken,
) -> DeleteResult {
    let mut result = DeleteResult {
        deleted: 0,
        total: tree.entries.len(),
        failure: None,
    };
    for node in &tree.entries {
        if let Err((message, outcome_unknown)) = remove_node(endpoint, node, closed).await {
            result.failure = Some(DeleteFailure {
                path: match endpoint {
                    CopyEndpoint::Local { .. } => std::path::Path::new(&*node.parent_path)
                        .join(&node.name)
                        .to_string_lossy()
                        .into_owned(),
                    CopyEndpoint::Remote { .. } => {
                        format!("{}/{}", node.parent_path.trim_end_matches('/'), node.name)
                    }
                },
                message,
                outcome_unknown,
            });
            break;
        }
        result.deleted += 1;
    }
    result
}

async fn remove_node(
    endpoint: &CopyEndpoint,
    node: &Node,
    closed: &CancellationToken,
) -> Result<(), (String, bool)> {
    if closed.is_cancelled() {
        return Err((CLOSED.into(), false));
    }
    match (endpoint, &node.snapshot) {
        (CopyEndpoint::Local { root, .. }, Snapshot::Local(snapshot)) => {
            let root = root.clone();
            let path = node.parent_path.clone();
            let identity = node.parent_identity.unwrap();
            let name = node.name.clone();
            let snapshot = snapshot.clone();
            local_io(move || {
                let parent = root.write_dir(&path)?;
                ensure_local_identity(&parent, identity)?;
                parent.delete_checked(&name, &snapshot)
            })
            .await
            .map_err(|message| (message, false))
        }
        (CopyEndpoint::Remote { client, .. }, Snapshot::Remote(snapshot)) => client
            .delete_checked(&node.parent_path, &node.name, snapshot, || {
                closed.is_cancelled()
            })
            .await
            .map_err(|error| (error.message, error.outcome_unknown)),
        _ => unreachable!("snapshot endpoint kind"),
    }
}

fn ensure_local_identity(dir: &LocalWriteDir, expected: DeleteIdentity) -> Result<(), String> {
    if dir.delete_directory_identity()? != expected {
        return Err("本机文件夹已变化。".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{sftp::LocationKind, sftp_local::LocalRoot};
    use std::{fs, path::Path};

    fn local(path: &Path) -> CopyEndpoint {
        let root = Arc::new(LocalRoot::new(path).unwrap());
        let dir = Arc::new(root.root_directory().unwrap());
        CopyEndpoint::Local { root, dir }
    }

    async fn preview(endpoint: &CopyEndpoint, names: &[&str]) -> Result<Plan, String> {
        let mut names: Vec<_> = names.iter().map(|name| name.to_string()).collect();
        let path = endpoint.path().to_owned();
        prepare_selection(&path, &mut names)?;
        let CopyEndpoint::Local { root, .. } = endpoint else {
            unreachable!()
        };
        let closed = root.cancellation_token();
        let expires = Instant::now() + PLAN_LIFETIME;
        Ok(Plan {
            location: Location {
                kind: LocationKind::Local,
                id: Uuid::new_v4(),
                path,
            },
            tree: scan(endpoint, &names, &closed, expires).await?,
            names,
            closed,
            expires,
        })
    }

    #[tokio::test]
    async fn execute_only_selected_entries_and_take_plan_once() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path();
        fs::create_dir_all(path.join("folder/nested")).unwrap();
        fs::write(path.join("folder/nested/a"), "a").unwrap();
        fs::write(path.join("selected"), "b").unwrap();
        fs::write(path.join("keep"), "c").unwrap();
        let endpoint = local(path);
        let plans = DeletePlans::default();
        let plan = preview(&endpoint, &["selected", "folder"]).await.unwrap();
        assert_eq!(plan.tree.directories, 2);
        assert_eq!(plan.tree.entries.len(), 4);
        assert!(path.join("folder/nested/a").is_file());
        let id = plans.store(plan);
        let plan = plans.take(id).unwrap();
        assert!(plans.take(id).is_err());
        let result = execute(&endpoint, &plan, &plan.closed).await.unwrap();
        assert_eq!((result.deleted, result.total), (4, 4));
        assert!(result.failure.is_none());
        assert!(!path.join("folder").exists());
        assert!(!path.join("selected").exists());
        assert_eq!(fs::read(path.join("keep")).unwrap(), b"c");
    }

    #[tokio::test]
    async fn invalid_expired_and_revoked_plans_do_not_mutate() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path();
        fs::write(path.join("a"), "keep").unwrap();
        let endpoint = local(path);
        for names in [
            &["a", ""][..],
            &["a", "."],
            &["a", ".."],
            &["a", "/"],
            &["a", "a"],
            &["a", "missing"],
        ] {
            assert!(preview(&endpoint, names).await.is_err(), "{names:?}");
            assert!(path.join("a").is_file());
        }
        let plans = DeletePlans::default();
        let mut plan = preview(&endpoint, &["a"]).await.unwrap();
        plan.expires = Instant::now();
        assert!(plans.take(plans.store(plan)).is_err());
        let plan = preview(&endpoint, &["a"]).await.unwrap();
        plan.closed.cancel();
        assert!(plans.take(plans.store(plan)).is_err());
        assert_eq!(fs::read(path.join("a")).unwrap(), b"keep");
    }

    #[tokio::test]
    async fn changed_children_fail_before_any_mutation() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path();
        fs::write(path.join("a"), "keep").unwrap();
        fs::create_dir(path.join("z-tree")).unwrap();
        fs::write(path.join("z-tree/child"), "same").unwrap();
        let endpoint = local(path);
        let first = preview(&endpoint, &["a", "z-tree"]).await.unwrap();
        let CopyEndpoint::Local { dir, .. } = &endpoint else {
            unreachable!()
        };
        dir.child_directory("z-tree")
            .unwrap()
            .rename_child("child", "replacement-backup")
            .unwrap();
        fs::write(path.join("z-tree/child"), "same").unwrap();
        assert!(execute(&endpoint, &first, &first.closed).await.is_err());
        assert_eq!(fs::read(path.join("a")).unwrap(), b"keep");
        let second = preview(&endpoint, &["a", "z-tree"]).await.unwrap();
        fs::write(path.join("z-tree/new-child"), "new").unwrap();
        assert!(execute(&endpoint, &second, &second.closed).await.is_err());
        assert!(path.join("a").is_file());
        assert!(path.join("z-tree/child").is_file());
        assert!(path.join("z-tree/new-child").is_file());
    }

    #[tokio::test]
    async fn over_depth_or_truncated_selection_does_not_mutate() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path();
        let deep = (0..MAX_DEPTH).fold(path.join("tree"), |path, _| path.join("d"));
        fs::create_dir_all(&deep).unwrap();
        fs::write(path.join("a"), "keep").unwrap();
        let endpoint = local(path);
        assert!(preview(&endpoint, &["a", "tree"]).await.is_err());
        assert!(deep.is_dir());
        fs::create_dir(path.join("wide")).unwrap();
        for index in 0..=MAX_ENTRIES {
            fs::write(path.join("wide").join(index.to_string()), "").unwrap();
        }
        assert_eq!(
            preview(&endpoint, &["a", "wide"]).await.err().unwrap(),
            INCOMPLETE
        );
        assert!(path.join("a").is_file());
        assert_eq!(
            fs::read_dir(path.join("wide")).unwrap().count(),
            MAX_ENTRIES + 1
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn links_are_rejected_before_deletion_and_never_followed_after_preflight() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let path = temp.path();
        fs::write(outside.path().join("keep"), "outside").unwrap();
        fs::write(path.join("a"), "keep").unwrap();
        fs::create_dir(path.join("tree")).unwrap();
        symlink(outside.path(), path.join("tree/link")).unwrap();
        let endpoint = local(path);
        assert!(preview(&endpoint, &["a", "tree"]).await.is_err());
        assert!(path.join("a").is_file());
        fs::remove_file(path.join("tree/link")).unwrap();
        fs::write(path.join("tree/keep"), "inside").unwrap();
        let plan = preview(&endpoint, &["a", "tree"]).await.unwrap();
        fs::rename(path.join("tree"), path.join("saved")).unwrap();
        symlink(outside.path(), path.join("tree")).unwrap();
        assert!(execute(&endpoint, &plan, &plan.closed).await.is_err());
        assert!(path.join("a").is_file());
        let result = remove_tree(&endpoint, &plan.tree, &plan.closed).await;
        assert_eq!((result.deleted, result.total), (1, 3));
        let failure = result.failure.unwrap();
        assert!(failure.path.ends_with("tree/keep"));
        assert!(!failure.outcome_unknown);
        assert_eq!(fs::read(outside.path().join("keep")).unwrap(), b"outside");
        assert_eq!(fs::read(path.join("saved/keep")).unwrap(), b"inside");
        assert!(fs::symlink_metadata(path.join("tree"))
            .unwrap()
            .is_symlink());
    }
}
