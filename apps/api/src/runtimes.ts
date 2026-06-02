// Sandbox runtime registry — the base layer for multiple execution backends.
//
// Today every sandbox is a Cloud Hypervisor microVM. This is the structural
// extension point for future kinds (WASM, etc.). STRUCTURE ONLY: a runtime
// marked 'planned' is a first-class, registered type — accepted by the schema,
// recorded on the sandbox row (sandboxes.runtime), discoverable via
// GET /v1/runtimes — but the create path refuses to BOOT one (501) until its
// provisioning logic exists. Fail-closed: we never silently boot an
// unimplemented runtime as a microVM.
//
// Adding a kind later is two steps: (1) add an entry here and flip status to
// 'available'; (2) branch the provisioning path on `sandboxes.runtime`. No
// schema change — the column already carries it.

export type RuntimeStatus = 'available' | 'planned';

export interface RuntimeDef {
  key: string;
  label: string;
  status: RuntimeStatus;   // 'available' = bootable now; 'planned' = registered, logic not yet built
  isDefault?: boolean;
  description: string;
}

export const DEFAULT_RUNTIME = 'microvm';

export const RUNTIMES: Record<string, RuntimeDef> = {
  microvm: {
    key: 'microvm',
    label: 'Cloud Hypervisor microVM',
    status: 'available',
    isDefault: true,
    description: 'Full Linux microVM (firecracker-class). The default and only implemented runtime.',
  },
  wasm: {
    key: 'wasm',
    label: 'WebAssembly',
    status: 'planned',
    description: 'WASM sandbox — structure registered; provisioning logic not yet implemented.',
  },
};

export const knownRuntime     = (k: string): boolean => Object.prototype.hasOwnProperty.call(RUNTIMES, k);
export const runtimeAvailable = (k: string): boolean => RUNTIMES[k]?.status === 'available';
export const listRuntimes     = (): RuntimeDef[] => Object.values(RUNTIMES);
