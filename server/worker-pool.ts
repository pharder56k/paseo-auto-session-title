export interface WorkerPool {
  runSlot<T>(
    limit: number,
    timeoutMs: number,
    task: (remainingMs: number) => Promise<T>,
  ): Promise<T>;
  withAgentLock<T>(agentId: string, task: () => Promise<T>): Promise<T>;
  stats(): { active: number; queued: number };
}

/**
 * 内存级并发控制：
 * - withAgentLock：确保同一 agentId 不会并发执行两次命名；
 * - runSlot：全插件共享的有界并发槽，防止批量扫描时瞬间派生过多 pi 进程。
 */
export function createWorkerPool(): WorkerPool {
  let active = 0;
  const waiters: Array<() => boolean> = [];
  const agentQueues = new Map<string, Promise<unknown>>();

  function pump(limit: number): void {
    const safeLimit = Math.max(1, Math.floor(limit));
    while (active < safeLimit && waiters.length > 0) {
      const next = waiters.shift();
      if (next && next()) {
        active += 1;
      }
    }
  }

  async function runSlot<T>(
    limit: number,
    timeoutMs: number,
    task: (remainingMs: number) => Promise<T>,
  ): Promise<T> {
    const safeLimit = Math.max(1, Math.floor(limit));
    const deadline = Date.now() + Math.max(1_000, timeoutMs);

    if (active < safeLimit) {
      active += 1;
    } else {
      await new Promise<void>((resolve, reject) => {
        let done = false;
        const remainingToWait = deadline - Date.now();
        if (remainingToWait <= 0) {
          reject(new Error("后台命名并发已满；本次保留原标题"));
          return;
        }
        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          const idx = waiters.indexOf(onReady);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error("后台命名排队超时；本次保留原标题"));
        }, remainingToWait);

        const onReady = (): boolean => {
          if (done) return false;
          done = true;
          clearTimeout(timer);
          resolve();
          return true;
        };

        waiters.push(onReady);
      });
    }

    try {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error("后台命名并发超时；本次保留原标题");
      }
      return await task(remainingMs);
    } finally {
      active = Math.max(0, active - 1);
      pump(safeLimit);
    }
  }

  function withAgentLock<T>(agentId: string, task: () => Promise<T>): Promise<T> {
    const prev = agentQueues.get(agentId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => task());
    const wrapped = run.finally(() => {
      if (agentQueues.get(agentId) === wrapped) {
        agentQueues.delete(agentId);
      }
    });
    agentQueues.set(agentId, wrapped);
    return run;
  }

  return {
    runSlot,
    withAgentLock,
    stats: () => ({ active, queued: waiters.length }),
  };
}
