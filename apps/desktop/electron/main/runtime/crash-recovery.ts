export type SessionTurnStatus = {
  sessionId: string;
  isRunning: boolean;
};

/** Settle every captured owner before allowing the replacement runtime to start. */
export async function settleCrashedTurns(options: {
  activeTurns: Map<string, string>;
  settleSession: (sessionId: string, turnId: string) => Promise<void>;
  onSettleError: (sessionId: string, error: unknown) => void;
  restart: () => Promise<void>;
}): Promise<void> {
  const crashedTurns = [...options.activeTurns.entries()];
  await Promise.all(crashedTurns.map(async ([sessionId, turnId]) => {
    try {
      await options.settleSession(sessionId, turnId);
    } catch (error) {
      options.onSettleError(sessionId, error);
    }
  }));
  await options.restart();
}

/** A delayed status read can settle only the generation it captured. */
export async function reconcileActiveTurns(options: {
  activeTurns: Map<string, string>;
  getStatus: (sessionId: string) => Promise<SessionTurnStatus>;
  finishTurn: (sessionId: string, turnId: string) => Promise<void>;
  onStatusError: (sessionId: string, error: unknown) => void;
  onSettleError: (sessionId: string, error: unknown) => void;
}): Promise<void> {
  const ownedTurns = [...options.activeTurns.entries()];
  await Promise.all(ownedTurns.map(async ([sessionId, turnId]) => {
    let status: SessionTurnStatus;
    try {
      status = await options.getStatus(sessionId);
      if (status.sessionId !== sessionId || typeof status.isRunning !== "boolean") {
        throw new Error("sidecar returned an invalid session status");
      }
    } catch (error) {
      options.onStatusError(sessionId, error);
      return;
    }
    if (status.isRunning || options.activeTurns.get(sessionId) !== turnId) return;
    try {
      await options.finishTurn(sessionId, turnId);
    } catch (error) {
      options.onSettleError(sessionId, error);
    }
  }));
}
