const { describe, expect, test } = require('@jest/globals');
const { parseCapEff, readProcessCapabilities, formatLowOwnerResolutionWarning } = require('./proc-caps');

describe('proc-caps diagnostics', () => {
  test('parses CapEff hex values and detects CAP_SYS_PTRACE bit 19', () => {
    expect(parseCapEff('Name:\tnode\nCapEff:\t0000000000000000\n')).toBe(0n);
    expect(parseCapEff('CapEff:\t0000000000080000')).toBe(0x80000n);
    expect(parseCapEff('NoCapHere: yes')).toBeNull();
    expect(readProcessCapabilities({ getuid: () => 1000, readStatus: () => 'CapEff:\t000001ffffffffff\n' }).hasSysPtrace).toBe(true);
    expect(readProcessCapabilities({ getuid: () => 1000, readStatus: () => 'CapEff:\t000001fffff7ffff\n' }).hasSysPtrace).toBe(false);

    const missing = readProcessCapabilities({
      getuid: () => 1000,
      readStatus: () => 'CapEff:\t0000000000000000\n',
    });
    expect(missing).toEqual({ uid: 1000, capEff: 0n, hasSysPtrace: false });

    const present = readProcessCapabilities({
      getuid: () => 1000,
      readStatus: () => 'CapEff:\t0000000000080000\n',
    });
    expect(present).toEqual({ uid: 1000, capEff: 0x80000n, hasSysPtrace: true });

    const unreadable = readProcessCapabilities({
      getuid: () => 1000,
      readStatus: () => { throw new Error('ENOENT'); },
    });
    expect(unreadable).toEqual({ uid: 1000, capEff: null, hasSysPtrace: null });
  });

  test('selects non-root capability warning only when uid is non-zero and CAP_SYS_PTRACE is absent', () => {
    const nonRoot = formatLowOwnerResolutionWarning({
      isContainerized: true,
      capabilities: { uid: 1000, capEff: 0n, hasSysPtrace: false },
    });
    expect(nonRoot).toContain('non-root UID 1000');
    expect(nonRoot).toContain('PUID/PGID');

    const rootWarn = formatLowOwnerResolutionWarning({
      isContainerized: true,
      capabilities: { uid: 0, capEff: 0n, hasSysPtrace: false },
    });
    expect(rootWarn).toContain('cap_add: [SYS_ADMIN]');
    expect(rootWarn).not.toContain('non-root UID');

    const nonRootWithCap = formatLowOwnerResolutionWarning({
      isContainerized: false,
      capabilities: { uid: 1000, capEff: 0x80000n, hasSysPtrace: true },
    });
    expect(nonRootWithCap).toContain('Grant cap_add: [SYS_PTRACE]');
  });
});
