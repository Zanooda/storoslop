import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	installProfileAlias,
	type ProfileAliasInstallOptions,
	readProfileAliasConfigFile,
	resolveProfileAliasCommandFromProcess,
} from "../src/cli/profile-alias";

describe("profile alias installer", () => {
	it("writes a bash-cstoroslopatible function that forwards subcommands through storoslop", async () => {
		const files = new Map<string, string>();

		const result = await installProfileAlias({
			profile: "work",
			aliasName: "storoslop-work",
			shellPath: "/bin/bash",
			platform: "linux",
			homeDir: "/home/me",
			readFile: async filePath => files.get(filePath) ?? "",
			writeFile: async (filePath, content) => {
				files.set(filePath, content);
			},
		});

		expect(result.configPath).toBe("/home/me/.bashrc");
		expect(result.command).toBe("storoslop --profile=work");
		expect(files.get("/home/me/.bashrc")).toContain("storoslop-work() {");
		expect(files.get("/home/me/.bashrc")).toContain('command storoslop --profile=work "$@"');
	});

	it("resolves source invocations without forcing the source checkout as cwd", () => {
		const command = resolveProfileAliasCommandFromProcess({
			argv: ["/bin/bun", "src/cli.ts"],
			cwd: "/repo/packages/coding-agent",
		});

		// path.resolve is platform-dependent (adds drive letter on Windows);
		// the code normalizes to forward slashes for POSIX shell fields.
		const expectedScriptPath = path.resolve("/repo/packages/coding-agent", "src/cli.ts");
		const expectedPosixPath = expectedScriptPath.replace(/\\/g, "/");

		expect(command.display).toBe(`/bin/bun ${expectedPosixPath}`);
		expect(command.posix).toBe(`'/bin/bun' '${expectedPosixPath}'`);
		expect(command.fish).toBe(`'/bin/bun' '${expectedPosixPath}'`);
		expect(command.powerShell).toBe(`'/bin/bun' '${expectedScriptPath}'`);
	});

	it("uses the installed command for a compiled standalone invocation", () => {
		const command = resolveProfileAliasCommandFromProcess({
			argv: ["bun", "/$bunfs/root/packages/coding-agent/src/cli.js"],
			compiled: true,
		});

		expect(command).toEqual({
			display: "storoslop",
			posix: "storoslop",
			fish: "storoslop",
			powerShell: "storoslop",
		});
	});

	it("normalizes a backslash runtime path for POSIX shell command fields", () => {
		// On Windows argv[0] is typically a native path like C:\Users\me\.bun\bin\bun.exe;
		// bash/zsh/fish fields must use forward slashes while PowerShell keeps the native path.
		const runtime = "C:\\Users\\me\\.bun\\bin\\bun.exe";
		const command = resolveProfileAliasCommandFromProcess({
			argv: [runtime, "src/cli.ts"],
			cwd: "/repo/packages/coding-agent",
		});

		const expectedScriptPath = path.resolve("/repo/packages/coding-agent", "src/cli.ts");
		const expectedPosixPath = expectedScriptPath.replace(/\\/g, "/");
		const posixRuntime = runtime.replace(/\\/g, "/");

		expect(command.display).toBe(`${posixRuntime} ${expectedPosixPath}`);
		expect(command.posix).toBe(`'${posixRuntime}' '${expectedPosixPath}'`);
		expect(command.fish).toBe(`'${posixRuntime}' '${expectedPosixPath}'`);
		expect(command.powerShell).toBe(`'${runtime}' '${expectedScriptPath}'`);
	});
	return { result, files, content: files.get(result.configPath) ?? "" };
}

const WIN_HOME = "C:\\Users\\me";
const pwshProfile = path.join(WIN_HOME, "Documents", "PowerShell", "Microsoft.PowerShell_profile.ps1");
const windowsPowerShellProfile = path.join(
	WIN_HOME,
	"Documents",
	"WindowsPowerShell",
	"Microsoft.PowerShell_profile.ps1",
);

describe("profile alias installer", () => {
	it.each([
		{
			label: "a bash function that forwards subcommands through storoslop",
			options: { shellPath: "/bin/bash", platform: "linux" },
			configPath: "/home/me/.bashrc",
			lines: ["storoslop-work() {", 'command storoslop --profile=work "$@"'],
		},
		{
			label: "a zsh alias under ZDOTDIR",
			options: { shellPath: "/bin/zsh", platform: "darwin", env: { ZDOTDIR: "/home/me/.config/zsh" } },
			configPath: "/home/me/.config/zsh/.zshrc",
			lines: ["storoslop-work() {"],
		},
		{
			label: "a fish function that forwards argv",
			options: { shellPath: "/opt/homebrew/bin/fish", platform: "darwin" },
			configPath: "/home/me/.config/fish/conf.d/storoslop-profiles.fish",
			lines: ["function storoslop-work --wraps storoslop", "command storoslop --profile=work $argv"],
		},
		{
			label: "a fish function under XDG_CONFIG_HOME",
			options: {
				shellPath: "/usr/bin/fish",
				platform: "linux",
				env: { XDG_CONFIG_HOME: "/home/me/.dotfiles/config" },
			},
			configPath: "/home/me/.dotfiles/config/fish/conf.d/storoslop-profiles.fish",
			lines: ["function storoslop-work --wraps storoslop"],
		},
		// PowerShell aliases cannot carry arguments.
		{
			label: "a PowerShell function",
			options: { shellPath: "pwsh.exe", platform: "win32", homeDir: WIN_HOME },
			configPath: pwshProfile,
			lines: ["function storoslop-work", "& storoslop --profile=work @args"],
		},
	] as Array<{ label: string; options: Partial<ProfileAliasInstallOptions>; configPath: string; lines: string[] }>)(
		"writes $label",
		async ({ options, configPath, lines }) => {
			const { result, content } = await install(options);
			expect(result.configPath).toBe(configPath);
			for (const line of lines) expect(content).toContain(line);
		},
	);

	it("reports the forwarded command and can target the current source invocation", async () => {
		expect((await install({ shellPath: "/bin/bash", platform: "linux" })).result.command).toBe("storoslop --profile=work");

		const script = "/repo/packages/coding-agent/src/cli.ts";
		const { result, content } = await install({
			shellPath: "/bin/zsh",
			platform: "darwin",
			command: {
				display: `bun ${script}`,
				posix: `bun '${script}'`,
				fish: `bun ${script}`,
				powerShell: `bun '${script}'`,
			},
		});
		expect(result.command).toBe(`bun ${script} --profile=work`);
		expect(content).toContain(`command bun '${script}' --profile=work "$@"`);
	});

	it.each([
		{
			label: "detects pwsh from PSModulePath",
			env: {
				PSModulePath: `${WIN_HOME}\\Documents\\PowerShell\\Modules;C:\\Program Files\\PowerShell\\7\\Modules;${WIN_HOME}\\Documents\\WindowsPowerShell\\Modules`,
			},
			shell: "pwsh",
			configPath: pwshProfile,
		},
		{
			label: "selects Windows PowerShell when only WindowsPowerShell modules are present",
			env: {
				PSModulePath: `${WIN_HOME}\\Documents\\WindowsPowerShell\\Modules;C:\\WINDOWS\\system32\\WindowsPowerShell\\v1.0\\Modules`,
			},
			shell: "powershell",
			configPath: windowsPowerShellProfile,
		},
		{
			label: "treats POWERSHELL_DISTRIBUTION_CHANNEL as a pwsh hint",
			env: { POWERSHELL_DISTRIBUTION_CHANNEL: "MSI:Windows 10 Pro" },
			shell: "pwsh",
			configPath: pwshProfile,
		},
	])("$label when SHELL is unset on Windows", async ({ env, shell, configPath }) => {
		const { result, content } = await install({ platform: "win32", homeDir: WIN_HOME, env });
		expect(result.shell).toBe(shell);
		expect(result.configPath).toBe(configPath);
		expect(content).toContain("& storoslop --profile=work @args");
	});

	it.each([
		// posix.join keeps backslashes, which bash/zsh/fish cannot resolve.
		{ shellPath: "/bin/bash", homeDir: WIN_HOME, env: {}, configPath: "C:/Users/me/.bashrc", reload: "." },
		{
			shellPath: "/bin/zsh",
			homeDir: WIN_HOME,
			env: { ZDOTDIR: "D:\\zdotdir" },
			configPath: "D:/zdotdir/.zshrc",
			reload: ".",
		},
		{
			shellPath: "/bin/fish",
			homeDir: WIN_HOME,
			env: { XDG_CONFIG_HOME: "D:\\xdg" },
			configPath: "D:/xdg/fish/conf.d/storoslop-profiles.fish",
			reload: "source",
		},
		// A UNC root must not collapse to /server/share/me.
		{
			shellPath: "/bin/bash",
			homeDir: "\\\\server\\share\\me",
			env: {},
			configPath: "//server/share/me/.bashrc",
			reload: ".",
		},
	])("normalizes Windows backslashes to $configPath for POSIX shells", async ({ configPath, reload, ...options }) => {
		const { result } = await install({ platform: "win32", ...options });
		expect(result.configPath).toBe(configPath);
		expect(result.reloadedWith).toBe(`${reload} '${configPath}'`);
	});

	it("replaces a previous block for the same alias", async () => {
		const previous = [
			"before",
			"# >>> storoslop profile alias: storoslop-work >>>",
			"alias storoslop-work='command storoslop --profile=old'",
			"# <<< storoslop profile alias: storoslop-work <<<",
			"after",
		].join("\n");
		const { content } = await install({ shellPath: "/bin/zsh", platform: "darwin" }, { "/home/me/.zshrc": previous });
		expect(content).toContain("before");
		expect(content).toContain("after");
		expect(content).toContain('command storoslop --profile=work "$@"');
		expect(content).not.toContain("--profile=old");
	});

	it("refuses to rewrite a malformed managed block missing its end marker", async () => {
		// A start marker without its matching end marker means a previous install
		// was interrupted or hand-edited. Appending a fresh block would let the
		// *next* install splice from the stale start through the new end, deleting
		// the user config in between. Refuse and preserve the file untouched.
		const original = [
			"# >>> storoslop profile alias: storoslop-work >>>",
			"storoslop-work() {",
			"export SECRET=keepme",
		].join("\n");
		const files = new Map<string, string>([["/home/me/.zshrc", original]]);
		let wrote = false;
		await expect(
			installProfileAlias({
				profile: "work",
				aliasName: "storoslop-work",
				shellPath: "/bin/zsh",
				platform: "darwin",
				homeDir: "/home/me",
				env: {},
				readFile: async () => original,
				writeFile: async () => {
					wrote = true;
				},
			}),
		).rejects.toThrow(/without a matching/);
		expect(wrote).toBe(false);
		expect(files.get("/home/me/.zshrc")).toBe(original);
	});

	it("refuses to shadow the base storoslop command case-insensitively", async () => {
		for (const aliasName of ["storoslop", "STOROSLOP"]) {
			await expect(
				installProfileAlias({
					profile: "work",
					aliasName,
					shellPath: "/bin/bash",
					homeDir: "/home/me",
				}),
			).rejects.toThrow("Refusing to shadow");
		}
	});

	it.each([
		{ options: { aliasName: "storoslop", shellPath: "/bin/bash" }, error: "Refusing to shadow" },
		{ options: { aliasName: "storoslop", shellPath: "/bin/bash" }, error: "Refusing to shadow" },
		{ options: { aliasName: "if", shellPath: "/bin/bash", platform: "linux" }, error: "reserved word" },
		{ options: { aliasName: "end", shellPath: "/opt/homebrew/bin/fish", platform: "linux" }, error: "reserved word" },
		{ options: { aliasName: "foreach", shellPath: "pwsh.exe", platform: "win32" }, error: "reserved word" },
		// POSIX sh does not read bash config files.
		{ options: { shellPath: "/bin/sh", platform: "linux" }, error: 'Unsupported shell "sh"' },
		{
			options: { profile: "work'; touch /tmp/pwn; #", shellPath: "/bin/bash", platform: "linux" },
			error: "Invalid storoslop profile",
		},
	] as Array<{ options: Partial<ProfileAliasInstallOptions>; error: string }>)(
		"rejects $options before writing",
		async ({ options, error }) => {
			const files = new Map<string, string>();
			await expect(
				installProfileAlias({
					profile: "work",
					aliasName: "storoslop-work",
					homeDir: "/home/me",
					writeFile: async (filePath, content) => {
						files.set(filePath, content);
					},
					...options,
				}),
			).rejects.toThrow(error);
			expect(files.size).toBe(0);
		},
	);

	it("treats missing shell config as empty but preserves other read failures", async () => {
		const failWith = (code: string) => async () => {
			throw Object.assign(new Error(code), { code });
		};
		await expect(readProfileAliasConfigFile("/home/me/.bashrc", failWith("ENOENT"))).resolves.toBe("");
		await expect(readProfileAliasConfigFile("/home/me/.bashrc", failWith("EACCES"))).rejects.toThrow("EACCES");
	});
});

describe("resolveProfileAliasCommandFromProcess", () => {
	// path.resolve adds a drive letter on Windows; POSIX shell fields use forward slashes.
	const scriptPath = path.resolve("/repo/packages/coding-agent", "src/cli.ts");
	const posixScript = scriptPath.replace(/\\/g, "/");

	it.each([
		{ runtime: "/bin/bun", posixRuntime: "/bin/bun" },
		// A native Windows argv[0]: POSIX fields get forward slashes, PowerShell keeps the native path.
		{ runtime: "C:\\Users\\me\\.bun\\bin\\bun.exe", posixRuntime: "C:/Users/me/.bun/bin/bun.exe" },
	])("resolves a source invocation by $runtime without forcing the checkout as cwd", ({ runtime, posixRuntime }) => {
		expect(
			resolveProfileAliasCommandFromProcess({ argv: [runtime, "src/cli.ts"], cwd: "/repo/packages/coding-agent" }),
		).toEqual({
			display: `${posixRuntime} ${posixScript}`,
			posix: `'${posixRuntime}' '${posixScript}'`,
			fish: `'${posixRuntime}' '${posixScript}'`,
			powerShell: `'${runtime}' '${scriptPath}'`,
		});
	});

	it("uses the installed command for a compiled standalone invocation", () => {
		expect(
			resolveProfileAliasCommandFromProcess({
				argv: ["bun", "/$bunfs/root/packages/coding-agent/src/cli.js"],
				compiled: true,
			}),
		).toEqual({ display: "storoslop", posix: "storoslop", fish: "storoslop", powerShell: "storoslop" });
	});
});
