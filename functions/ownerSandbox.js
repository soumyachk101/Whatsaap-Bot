// Owner-only code runner. The context gets no host functions, and string
// compilation (eval / Function) is disabled so a sandbox value cannot reach
// the host process.

const MAX_CODE_LENGTH = 4000;
const TIMEOUT_MS = 1000;

export async function runOwnerCode(code) {
	if (typeof code !== "string" || !code.trim()) {
		throw new Error("Provide code to execute.");
	}
	if (code.length > MAX_CODE_LENGTH) {
		throw new Error("Code is too long.");
	}
	const { default: vm } = await import("node:vm");
	return vm.runInNewContext(code, Object.create(null), {
		timeout: TIMEOUT_MS,
		displayErrors: false,
		contextCodeGeneration: { strings: false, wasm: false },
	});
}
