import { register } from "../config/registry";

export const DEFAULT_REMOTE_BACKEND_URL = "wss://slop-arbiter.storo.cloud";

export const cfgRemoteEnabled = register({
	id: "remote.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Remote",
		label: "Remote Control",
		description: "Register live sessions with the backend so the mobile app can view and control them",
	},
});

export const cfgRemoteBackendUrl = register({
	id: "remote.backendUrl",
	type: "string",
	default: DEFAULT_REMOTE_BACKEND_URL,
	ui: {
		tab: "interaction",
		group: "Remote",
		label: "Remote Backend URL",
		description: "Backend service used by the mobile app (wss:// or ws://localhost)",
	},
});
