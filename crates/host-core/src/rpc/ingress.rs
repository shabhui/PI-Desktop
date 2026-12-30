//! Bounded request-task ownership at the transport boundary.
use super::*;

// Waiting tools already have a bounded execution queue. Give that domain enough
// transport slots for its existing active + queued capacity instead of competing
// with ordinary RPCs. Approval and pre-admission waits still occupy these slots.
const MAX_TOOL_REQUESTS: usize =
    crate::tool_budget::MAX_IN_FLIGHT_TOOLS + crate::tool_budget::MAX_QUEUED_TOOLS;
const MAX_ORDINARY_REQUESTS: usize = 32;
// One additional wave may wait for a normal handler. Reserve total ownership
// before spawning so saturation cannot create an unbounded semaphore backlog.
const MAX_ORDINARY_TOTAL_REQUESTS: usize = 2 * MAX_ORDINARY_REQUESTS;
// File-batch preparation is a separate bounded burst from interactive RPCs.
const MAX_FILE_BATCH_REQUESTS: usize = 32;
const MAX_FILE_BATCH_TOTAL_REQUESTS: usize = 2 * MAX_FILE_BATCH_REQUESTS;
const MAX_CONTROL_REQUESTS: usize = 8;

pub(super) struct Ingress {
    ordinary: Arc<Semaphore>,
    ordinary_active: Arc<Semaphore>,
    file_batches: Arc<Semaphore>,
    file_batches_active: Arc<Semaphore>,
    tools: Arc<Semaphore>,
    control: Arc<Semaphore>,
}

impl Ingress {
    pub(super) fn new() -> Self {
        Self {
            ordinary: Arc::new(Semaphore::new(MAX_ORDINARY_TOTAL_REQUESTS)),
            ordinary_active: Arc::new(Semaphore::new(MAX_ORDINARY_REQUESTS)),
            file_batches: Arc::new(Semaphore::new(MAX_FILE_BATCH_TOTAL_REQUESTS)),
            file_batches_active: Arc::new(Semaphore::new(MAX_FILE_BATCH_REQUESTS)),
            tools: Arc::new(Semaphore::new(MAX_TOOL_REQUESTS)),
            control: Arc::new(Semaphore::new(MAX_CONTROL_REQUESTS)),
        }
    }

    fn slots(&self, method: &str) -> &Arc<Semaphore> {
        match method {
            "tools.execute" => &self.tools,
            "tools.fileBatchCapabilities" | "tools.fileBatchRegister" | "tools.fileBatchSeal" => {
                &self.file_batches
            }
            // Only operations that release tool waits/resources use the reserve.
            // Prefix matching would let arbitrary work bypass ordinary admission.
            "tools.abort"
            | "tools.fileBatchClose"
            | "tools.fileBatchAbandon"
            | "permissions.resolve" => &self.control,
            _ => &self.ordinary,
        }
    }
    pub(super) fn dispatch(
        &self,
        req: JsonRpcRequest,
        state: Arc<Mutex<AppState>>,
        tx: mpsc::UnboundedSender<String>,
        tasks: &mut tokio::task::JoinSet<()>,
    ) {
        let Some(id) = req.id else { return };
        let method = req.method;
        let params = req.params.unwrap_or(json!({}));
        let slots = self.slots(&method);
        let active_pool = if Arc::ptr_eq(slots, &self.ordinary) {
            Some(self.ordinary_active.clone())
        } else if Arc::ptr_eq(slots, &self.file_batches) {
            Some(self.file_batches_active.clone())
        } else {
            None
        };
        let permit = match slots.clone().try_acquire_owned() {
            Ok(permit) => permit,
            Err(_) => {
                response_limits::send_response(
                    &tx,
                    JsonRpcResponse {
                        jsonrpc: "2.0",
                        id,
                        result: None,
                        error: Some(rpc_err(
                            -32029,
                            "host RPC capacity is exhausted",
                            "HOST_OVERLOADED",
                        )),
                    },
                );
                return;
            }
        };
        tasks.spawn(async move {
            let _permit = permit;
            let budget = request_budget_ms(&method, &params);
            // Flush deferred durable writes before replying, just as for every
            // other transport request. The permit covers this bookkeeping too.
            let mut active = None;
            let run = async {
                if let Some(pool) = active_pool {
                    active = Some(
                        tokio::time::timeout(
                            std::time::Duration::from_millis(
                                crate::tool_budget::TOOL_QUEUE_WAIT_MS,
                            ),
                            pool.acquire_owned(),
                        )
                        .await
                        .map_err(|_| {
                            rpc_err(-32029, "host RPC admission timed out", "HOST_OVERLOADED")
                        })?
                        .expect("ingress never closes its semaphore"),
                    );
                }
                handle_request(state, &method, params, tx.clone()).await
            };
            let (handled, committed) =
                transcripts::commit_writes_of(with_request_budget(budget, run)).await;
            response_limits::send_response(&tx, response_for(id, handled, committed));
            drop(active);
        });
    }
}

#[cfg(test)]
mod tests;
