const fs = require('node:fs');

const CAP_SYS_PTRACE_BIT = 19n;

function parseCapEff(statusText) {
  const match = /^CapEff:\s*([0-9a-fA-F]+)\s*$/m.exec(String(statusText || ''));
  if (!match) {
    return null;
  }
  try {
    return BigInt('0x' + match[1]);
  } catch {
    return null;
  }
}

function readProcessCapabilities({
  getuid = () => (typeof process.getuid === 'function' ? process.getuid() : null),
  readStatus = () => fs.readFileSync('/proc/self/status', 'utf8'),
} = {}) {
  const uid = getuid();
  let statusText = '';
  try {
    statusText = readStatus();
  } catch {
    statusText = '';
  }
  const capEff = parseCapEff(statusText);
  const hasSysPtrace = capEff === null ? null : (capEff & (1n << CAP_SYS_PTRACE_BIT)) !== 0n;
  return { uid, capEff, hasSysPtrace };
}

function formatLowOwnerResolutionWarning({ isContainerized, capabilities }) {
  if (capabilities && capabilities.uid !== null && capabilities.uid !== 0 && capabilities.hasSysPtrace === false) {
    return `Low owner resolution via /proc. Running as non-root UID ${capabilities.uid} without effective CAP_SYS_PTRACE. Docker cap_add does not grant effective capabilities when user: is set, and portracker does not drop privileges via PUID/PGID. Remove user: in Compose (or apply setcap cap_sys_ptrace+ep in a custom image) to resolve host process owners.`;
  }
  if (isContainerized) {
    return 'Low owner resolution via /proc. Hint: On Docker Desktop (macOS/Windows), enable cap_add: [SYS_ADMIN] to allow namespace tools (nsenter) in collectors; on Linux hosts, ensure cap_add: [SYS_PTRACE] and security_opt: [apparmor:unconfined] with /proc:/host/proc:ro.';
  }
  return 'Low owner resolution via /proc. Hint: Grant cap_add: [SYS_PTRACE] and security_opt: [apparmor:unconfined], and mount /proc from the host if running in a container (e.g., /proc:/host/proc:ro).';
}

module.exports = {
  CAP_SYS_PTRACE_BIT,
  parseCapEff,
  readProcessCapabilities,
  formatLowOwnerResolutionWarning,
};
