//! Own a tool's cancellation registration even when its RPC future is dropped.
use super::*;

struct Registration {
    session: String,
    call: String,
    tool: String,
    receiver: tokio::sync::watch::Receiver<bool>,
}

impl Registration {
    fn clear(self, state: &mut AppState, aborted: bool) {
        let sender = if matches!(self.tool.as_str(), "Bash" | "GenerateImages") {
            state
                .active_bash_cancellations
                .get(&(self.session.clone(), self.call.clone()))
        } else {
            state.active_tool_cancellations.get(&(
                self.session.clone(),
                self.call.clone(),
                self.tool.clone(),
            ))
        };
        // Deferred cleanup must not remove a newer call reusing the same ID.
        if !sender.is_some_and(|sender| sender.subscribe().same_channel(&self.receiver)) {
            return;
        }
        if aborted {
            if let Some(sender) = sender {
                let _ = sender.send(true);
            }
        }
        state.cancel_pending_permission(&self.session, &self.call);
        if matches!(self.tool.as_str(), "Bash" | "GenerateImages") {
            state.clear_bash_cancellation(&self.session, &self.call);
        } else {
            state.clear_tool_cancellation(&self.session, &self.call, &self.tool);
        }
    }
}

pub(super) struct ToolCancellation {
    state: Arc<Mutex<AppState>>,
    registration: Option<Registration>,
}

impl ToolCancellation {
    pub(super) fn new(
        state: Arc<Mutex<AppState>>,
        params: &ToolsExecuteParams,
        receiver: Option<&tokio::sync::watch::Receiver<bool>>,
    ) -> Self {
        Self {
            state,
            registration: receiver.map(|receiver| Registration {
                session: params.session_id.clone(),
                call: params.tool_call_id.clone(),
                tool: params.tool_name.clone(),
                receiver: receiver.clone(),
            }),
        }
    }

    pub(super) async fn finish(&mut self) {
        let mut state = self.state.lock().await;
        if let Some(registration) = self.registration.take() {
            registration.clear(&mut state, false);
        }
    }
}

impl Drop for ToolCancellation {
    fn drop(&mut self) {
        let Some(registration) = self.registration.take() else {
            return;
        };
        if let Ok(mut state) = self.state.try_lock() {
            registration.clear(&mut state, true);
        } else {
            // Only registered calls need this deferred lock. While AppState is
            // held no new registrations can be created; ingress bounds owners.
            // Running file workers retain their independent execution leases.
            let state = self.state.clone();
            tokio::spawn(async move {
                registration.clear(&mut *state.lock().await, true);
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_cleanup_cannot_remove_a_reused_call_registration() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = AppState::open(dir.path()).unwrap();
        for tool in ["Read", "Bash"] {
            let register = |state: &mut AppState| {
                if tool == "Bash" {
                    state.register_bash_cancellation("s", "c").unwrap()
                } else {
                    state.register_tool_cancellation("s", "c", tool).unwrap()
                }
            };
            let old = Registration {
                session: "s".into(),
                call: "c".into(),
                tool: tool.into(),
                receiver: register(&mut state),
            };
            if tool == "Bash" {
                state.clear_bash_cancellation("s", "c");
            } else {
                state.clear_tool_cancellation("s", "c", tool);
            }
            let current = register(&mut state);
            old.clear(&mut state, true);
            assert!(!*current.borrow());
            assert!(current.has_changed().is_ok());
            Registration {
                session: "s".into(),
                call: "c".into(),
                tool: tool.into(),
                receiver: current.clone(),
            }
            .clear(&mut state, true);
            assert!(*current.borrow());
        }
        assert!(state.active_tool_cancellations.is_empty());
        assert!(state.active_bash_cancellations.is_empty());
    }
}
