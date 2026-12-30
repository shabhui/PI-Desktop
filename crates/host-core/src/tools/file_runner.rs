//! Blocking file-body ownership: retain the lease through work and child cleanup.
use super::{
    hashline, tool_edit, tool_glob, tool_grep, tool_read, tool_write, write_scope, HashlineContext,
};
use crate::workspace::ContainedRoots;
use serde_json::Value;
use std::path::Path;
use std::sync::Arc;
use tokio::sync::watch;

pub(super) struct FileToolPaths<'a> {
    pub workspace: Option<&'a Path>,
    pub roots: ContainedRoots,
    pub allow_external_paths: bool,
    pub write_scope: Option<write_scope::BoundWriteScope>,
}

/// Synchronous filesystem work stays off async workers. Cancelling its waiter
/// closes the ownership channel, allowing an rg child to stop and be reaped.
/// The blocking body, not the waiter, still owns the file lease until it exits.
pub(super) async fn run(
    paths: FileToolPaths<'_>,
    tool_name: &str,
    args: &Value,
    timeout_ms: Option<u64>,
    hashline: Option<&HashlineContext<'_>>,
    lease: Option<(
        Arc<crate::tool_budget::ToolPermit>,
        Arc<crate::file_resources::FileResources>,
    )>,
) -> Result<Value, hashline::ToolError> {
    let FileToolPaths {
        workspace,
        roots,
        allow_external_paths,
        write_scope,
    } = paths;
    let workspace = workspace.map(Path::to_path_buf);
    let tool_name = tool_name.to_string();
    let args = args.clone();
    let hashline = hashline.map(|ctx| (ctx.session_id.to_string(), ctx.store.clone()));
    #[cfg(test)]
    let test_rg = super::grep_rg::current_test_rg();
    let (_owner, cancellation) = watch::channel(());
    let mut budget = super::SearchBudget::new(cancellation, timeout_ms);
    tokio::task::spawn_blocking(move || {
        let _file_lease = lease;
        #[cfg(test)]
        super::file_lease_tests::pause(
            workspace.as_deref(),
            args.get("path").and_then(Value::as_str),
        );
        if let Some((_, resources)) = &_file_lease {
            resources
                .validate(
                    workspace.as_deref(),
                    &roots,
                    &tool_name,
                    &args,
                    allow_external_paths,
                )
                .map_err(|e| hashline::ToolError::new("TOOL_FAILED", e))?;
        }
        #[cfg(test)]
        let _test_rg = test_rg.map(super::grep_rg::install_test_rg_command);
        let hashline = hashline.as_ref().map(|(id, store)| HashlineContext {
            session_id: id,
            store,
        });
        let (workspace, roots, hashline) = (workspace.as_deref(), &roots, hashline.as_ref());
        let args = &args;
        match tool_name.as_str() {
            "Read" => tool_read(workspace, roots, args, allow_external_paths, hashline, &|| {
                budget.stopped()
            })
            .map_err(Into::into),
            "Glob" => tool_glob(
                workspace,
                roots,
                args,
                allow_external_paths,
                _file_lease
                    .as_ref()
                    .map(|(permit, _)| permit.listing_session()),
                &mut budget,
            )
            .map_err(Into::into),
            "Grep" => tool_grep(
                workspace,
                roots,
                args,
                allow_external_paths,
                hashline,
                &mut budget,
            )
            .and_then(|value| budget.finish(value))
            .map_err(Into::into),
            "Write" => tool_write(
                workspace,
                roots,
                args,
                allow_external_paths,
                hashline,
                write_scope.as_ref(),
            ),
            // The caller routes only these five file tools here.
            _ => tool_edit(
                workspace,
                roots,
                args,
                allow_external_paths,
                hashline,
                write_scope.as_ref(),
            ),
        }
    })
    .await
    .map_err(|error| hashline::ToolError::new("INTERNAL", format!("tool task failed: {error}")))?
}
