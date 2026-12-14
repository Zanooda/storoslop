import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { ACP_TERMINAL_AUTH_FLAG, prepareAcpTerminalAuthArgs } from "@oh-my-pi/pi-coding-agent/modes/acp/terminal-auth";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import pkg from "../package.json";
import { expectAcpStructure } from "./helpers/acp-schema";

const arkInitializeResponse = type({
	protocolVersion: "number",
	"_meta?": type({ "[string]": "unknown" }).or("null"),
	"agentCapabilities?": type({ "[string]": "unknown" }),
	"agentInfo?": type({ "[string]": "unknown" }).or("null"),
	"authMethods?": type({ "[string]": "unknown" }).array(),
});

function createAgent(): AcpAgent {
	const connection = { signal: new AbortController().signal } as AgentSideConnection;
	return new AcpAgent(connection, async () => {
		throw new Error("Initialize must not create a session");
	});
}

describe("ACP initialize conformance", () => {
	it("only advertises the agent-managed auth method when the client lacks terminal capability", async () => {
		const agent = await createAgent();
		const response = await agent.initialize(buildInitializeRequest());
		expectAcpStructure(arkInitializeResponse, response);
		expect(response.authMethods).toHaveLength(1);
		const [agentMethod] = response.authMethods!;
		// AuthMethodAgent omits the `type` discriminator per ACP spec — the absence is the signal.
		expect((agentMethod as { type?: string }).type).toBeUndefined();
		expect(agentMethod).toEqual(
			expect.objectContaining({
				id: "agent",
				name: expect.any(String),
				description: expect.any(String),
			}),
		);
	});

	it("appends the terminal setup method when the client opts in via clientCapabilities.auth.terminal", async () => {
		const agent = await createAgent();
		const response = await agent.initialize(
			buildInitializeRequest({ clientCapabilities: { auth: { terminal: true } } }),
		);
		expectAcpStructure(arkInitializeResponse, response);
		expect(response.authMethods).toHaveLength(2);
		const [first, second] = response.authMethods!;
		expect((first as { type?: string }).type).toBeUndefined();
		expect(first).toEqual(expect.objectContaining({ id: "agent" }));
		expect(response.authMethods![1]).toEqual(
			expect.objectContaining({
				type: "terminal",
				id: "terminal",
				args: [ACP_TERMINAL_AUTH_FLAG],
			}),
		);
		void second;
	});

	it("uses a terminal auth arg that removes ACP mode before launching the interactive setup flow", () => {
		const result = prepareAcpTerminalAuthArgs(["--mode", "acp", "--no-extensions", ACP_TERMINAL_AUTH_FLAG]);

		expect(result).toEqual({
			args: ["--no-extensions"],
			terminalAuth: true,
		});
		expect(prepareAcpTerminalAuthArgs(["--mode=acp", ACP_TERMINAL_AUTH_FLAG])).toEqual({
			args: [],
			terminalAuth: true,
		});
	});

	it("declares agentInfo.version that matches the published package version", async () => {
		const agent = await createAgent();
		const response = await agent.initialize(buildInitializeRequest());
		const pkgPath = path.join(import.meta.dir, "..", "package.json");
		const pkg = (await Bun.file(pkgPath).json()) as { version: string };
		expect(response.agentInfo).toEqual(
			expect.objectContaining({
				name: "storoslop",
				title: "Storoslop",
				version: VERSION,
			}),
		);
		expect(response.agentInfo!.version).toBe(pkg.version);
	});

	it("preserves the agentCapabilities contract clients depend on", async () => {
		const agent = await createAgent();
		const response = await agent.initialize(buildInitializeRequest());
		expectAcpStructure(arkInitializeResponse, response);
		expect(response.authMethods).toEqual([
			expect.objectContaining({ id: "agent", name: expect.any(String), description: expect.any(String) }),
		]);
		// AuthMethodAgent omits the type discriminator on the wire.
		expect(response.authMethods?.[0]).not.toHaveProperty("type");
		expect(response.agentInfo).toEqual(expect.objectContaining({ title: "storoslop", version: pkg.version }));
		expect(response.agentCapabilities).toEqual(
			expect.objectContaining({
				loadSession: true,
				mcpCapabilities: expect.objectContaining({ http: true, sse: true }),
				promptCapabilities: expect.objectContaining({ embeddedContext: true, image: true }),
				sessionCapabilities: expect.objectContaining({
					list: expect.any(Object),
					fork: expect.any(Object),
					resume: expect.any(Object),
					close: expect.any(Object),
				}),
			}),
		);
		expect(response._meta).toEqual({ steering: { supported: true } });
	});

	it("appends terminal setup only for an opted-in client", async () => {
		const response = await createAgent().initialize({
			protocolVersion: 1,
			clientCapabilities: { auth: { terminal: true } },
		});
		expectAcpStructure(arkInitializeResponse, response);
		expect(response.authMethods).toEqual([
			expect.objectContaining({ id: "agent" }),
			expect.objectContaining({ type: "terminal", id: "terminal", args: [ACP_TERMINAL_AUTH_FLAG] }),
		]);
	});

	it.each([[["--mode", "acp"]], [["--mode=acp"]]])("strips ACP mode from terminal setup (%j)", mode => {
		expect(prepareAcpTerminalAuthArgs([...mode, "--no-extensions", ACP_TERMINAL_AUTH_FLAG])).toEqual({
			args: ["--no-extensions"],
			terminalAuth: true,
		});
	});
});
