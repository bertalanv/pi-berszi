import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * guard — per-machine toggle for the bigpowers bash guard.
 *
 * The bundled bigpowers `omp-hooks.ts` guard (destructive-git argv,
 * merge blocking, conventional commits) registers its `tool_call`
 * handler only when the flag file `bigpowers-guard.disabled` is absent
 * from the agent dir (FORK-013 in the bigpowers fork). This feature is
 * the toggle for that flag:
 *
 *   /berszi guard on   — remove the flag: the guard installs
 *   /berszi guard off  — create the flag: the guard stays unloaded
 *
 * Skills and the `bigpowers_skill` tool are unaffected; only the bash
 * guard is switched. pi-berszi loads before bigpowers in the package
 * manifest, so the flag written here is already in place when
 * omp-hooks.ts runs its factory. The /berszi command handler reloads
 * the runtime after a guard toggle, because the handler is only
 * (un)registered when omp-hooks.ts's factory re-runs — writing the
 * flag alone leaves the already-registered handler blocking until
 * the next manual /reload.
 */

function flagPath(): string {
	return join(getAgentDir(), "bigpowers-guard.disabled");
}

export const guardFeature = {
	name: "guard",
	description: "bigpowers bash guard (merge blocking, destructive-git argv): on/off via the bigpowers-guard.disabled flag file",
	enable(_pi: ExtensionAPI): boolean {
		try {
			if (existsSync(flagPath())) unlinkSync(flagPath());
			return true;
		} catch {
			return false;
		}
	},
	disable(_pi: ExtensionAPI): boolean {
		try {
			writeFileSync(flagPath(), "", { flag: "wx" });
			return true;
		} catch {
			// Flag already present — that is the desired state.
			return existsSync(flagPath());
		}
	},
	attached(): boolean {
		// Nothing to attach: the flag file is the mechanism, and it is
		// re-read on every factory run. Report success either way so the
		// session-start notice never calls this a failure.
		return true;
	},
};
