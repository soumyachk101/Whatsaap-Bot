// PM2 sets pm_id on the process it supervises and restarts it after exit.
// Spawning another node in that case leaves two bots on one WhatsApp session.
// PM2_HOME is not used: it can be set in a shell that is not the supervised process.

export function shouldLetSupervisorRestart(env = process.env) {
	return env.pm_id !== undefined && String(env.pm_id) !== "";
}
