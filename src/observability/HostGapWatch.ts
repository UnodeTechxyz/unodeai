const SAMPLE_MS = 50;
const GAP_MS = 1000;

const hostSampling = {
  now: () => performance.now(),
  // CPU usage is for the entire extension-host process, including other extensions and worker threads.
  cpuUsage: () => process.cpuUsage(),
  schedule(sample: () => void, intervalMs: number): () => void {
    const timer = setInterval(sample, intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  },
};

export function startHostGapWatch(log: (line: string) => void, sampling = hostSampling) {
  let sampledAt = sampling.now();
  let sampledCpu = sampling.cpuUsage();
  let stageAtDeadline: string | undefined;

  const dispose = sampling.schedule(() => {
    const now = sampling.now();
    const cpu = sampling.cpuUsage();
    const elapsedMs = now - sampledAt;
    const cpuMs = (cpu.user - sampledCpu.user + cpu.system - sampledCpu.system) / 1000;
    const stage = stageAtDeadline;
    sampledAt = now;
    sampledCpu = cpu;
    stageAtDeadline = undefined;
    if (elapsedMs - SAMPLE_MS > GAP_MS) {
      log(`[host-gap] elapsedMs=${elapsedMs.toFixed(2)} cpuMs=${cpuMs.toFixed(2)}${stage ? ` stage=${stage}` : ''}`);
    }
  }, SAMPLE_MS);

  return {
    observeSynchronousStage(stage: string, began: number, ended: number): void {
      // Only label a gap when this synchronous stage was executing at the missed sample.
      const deadline = sampledAt + SAMPLE_MS;
      if (began <= deadline && ended - deadline > GAP_MS) stageAtDeadline = stage;
    },
    dispose,
  };
}
