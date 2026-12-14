import { afterEach, beforeAll, describe, expect, it, type Mock, spyOn, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as pluginCli from "@oh-my-pi/pi-coding-agent/cli/plugin-cli";
import * as updateCli from "@oh-my-pi/pi-coding-agent/cli/update-cli";
import {
	buildBunInstallArgs,
	buildHomebrewUpdateArgs,
	buildMiseForceInstallArgs,
	buildMiseUpdateEnv,
	buildMiseUpgradeArgs,
	buildNpmInstallArgs,
	buildNpmUpdateEnv,
	buildRenameCleanupPackages,
	downloadVerifiedBinary,
	isMuslLinuxForTest,
	type InstalledVersionVerification,
	managedInstallName,
	migrateRenamedInstall,
	parseReportedVersion,
	parseUpdateArgs,
	pruneBunInstallCache,
	type ReleaseInfo,
	type RenameMigrationSteps,
	replaceBinaryForUpdate,
	resolveBunGlobalNodeModulesDirFromLocations,
	resolveReleaseBinaryAsset,
	selectFallbackBinaryAsset,
	resolveReleaseDist,
	resolveReleaseRename,
	resolveGitHubTokenForTest,
	resolveUpdateMethodForTest,
	resolveUpdateTargetFromPath,
	shouldForceBinaryUpdate,
	sweepStaleUpdateArtifacts,
	updateViaBinaryAt,
	updateViaShimTakeover,
	verifyInstalledVersion,
} from "@oh-my-pi/pi-coding-agent/cli/update-cli";
import Update from "@oh-my-pi/pi-coding-agent/commands/update";
import { $which, ptree, removeWithRetries } from "@oh-my-pi/pi-utils";
import type { CliConfig } from "@oh-my-pi/pi-utils/cli";

const miseBinary = Bun.env.MISE_BIN ?? $which("mise");
const npmBinary = $which("npm");
/** npm before 11.10.0 ignores `min-release-age`; probed from a neutral dir since workspaces abort the query. */
const npmSupportsReleaseAge = (() => {
	if (!npmBinary) return false;
	const probe = Bun.spawnSync([npmBinary, "config", "get", "min-release-age"], { cwd: os.tmpdir(), stderr: "ignore" });
	return probe.exitCode === 0 && probe.stdout.toString().trim() !== "undefined";
})();

// The update paths print status glyphs from the module `theme`, which real CLI
// startup assigns via initTheme. Mirror that here so the unit tests can slice the
// CLI module without booting the full app.
beforeAll(async () => {
	const loadedTheme = await getThemeByName("dark");
	if (loadedTheme) setThemeInstance(loadedTheme);
});

const tempDirs: string[] = [];
let logSpy: Mock<typeof console.log>;

beforeEach(() => {
	logSpy = spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(tempDirs.splice(0).map(dir => removeWithRetries(dir)));
});

async function makeTempDir(): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "storoslop-update-test-")));
	tempDirs.push(dir);
	return dir;
}

/** Run `fn` with `process.platform` reporting `platform` until its promise settles. */
async function withPlatform<T>(platform: NodeJS.Platform, fn: () => T | Promise<T>): Promise<T> {
	const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
	if (!descriptor) throw new Error("process.platform descriptor missing");
	Object.defineProperty(process, "platform", { ...descriptor, value: platform });
	try {
		return await fn();
	} finally {
		Object.defineProperty(process, "platform", descriptor);
	}
}

/** npm's global layout: `<prefix>/bin` + `<prefix>/lib/node_modules` on POSIX; both rooted at `<prefix>` on Windows. */
function npmGlobalLayout(prefix: string): { binDir: string; nodeModulesDir: string } {
	return process.platform === "win32"
		? { binDir: prefix, nodeModulesDir: path.join(prefix, "node_modules") }
		: { binDir: path.join(prefix, "bin"), nodeModulesDir: path.join(prefix, "lib", "node_modules") };
}

/** Symlinks `alias` to `target`, creating the alias's parent; `relative` stores the target relative to it. */
async function linkAlias(alias: string, target: string, relative = false): Promise<void> {
	await fs.mkdir(path.dirname(alias), { recursive: true });
	await fs.symlink(relative ? path.relative(path.dirname(alias), target) : target, alias);
}

describe("update command plugin dispatch", () => {
	it("routes -l to plugin upgrade and other flags to the app updater", async () => {
		const config: CliConfig = { bin: "storoslop", version: "0.0.0-test", commands: new Map() };
		const pluginSpy = spyOn(pluginCli, "runPluginCommand").mockResolvedValue(undefined);
		const updateSpy = spyOn(updateCli, "runUpdateCommand").mockResolvedValue({ kind: "current" });

		await new Update(["-l"], config).run();
		expect(pluginSpy).toHaveBeenCalledWith({ action: "upgrade", args: [], flags: {} });
		expect(updateSpy).not.toHaveBeenCalled();

		expect(updateSpy).toHaveBeenCalledWith({ force: true, check: true });
		expect(pluginSpy).not.toHaveBeenCalled();
	});
});

describe("parseUpdateArgs", () => {
	it("preserves the legacy plugin update shorthand", () => {
		expect(parseUpdateArgs(["update", "-l"])).toEqual({ force: false, check: false, plugins: true });
	});
});
describe("GitHub update credentials", () => {
	it("prefers an explicit environment token over gh auth", async () => {
		let calls = 0;
		const token = await resolveGitHubTokenForTest({
			envToken: "env-token",
			ghPath: "gh",
			runGhAuthToken: async () => {
				calls += 1;
				return "keyring-token";
			},
		});
		expect(token).toBe("env-token");
		expect(calls).toBe(0);
	});

	it("uses gh auth when no environment token is configured", async () => {
		const token = await resolveGitHubTokenForTest({
			envToken: "",
			ghPath: "gh",
			runGhAuthToken: async path => path + "-token  ",
		});
		expect(token).toBe("gh-token");
	});

	it("falls back to GH_TOKEN when GITHUB_TOKEN is empty", async () => {
		const previousGitHubToken = Bun.env.GITHUB_TOKEN;
		const previousGhToken = Bun.env.GH_TOKEN;
		Bun.env.GITHUB_TOKEN = "";
		Bun.env.GH_TOKEN = "gh-env-token";
		try {
			expect(await resolveGitHubTokenForTest({ ghPath: null })).toBe("gh-env-token");
		} finally {
			if (previousGitHubToken === undefined) delete Bun.env.GITHUB_TOKEN;
			else Bun.env.GITHUB_TOKEN = previousGitHubToken;
			if (previousGhToken === undefined) delete Bun.env.GH_TOKEN;
			else Bun.env.GH_TOKEN = previousGhToken;
		}
	});

	it("keeps anonymous fallback when gh is unavailable", async () => {
		const token = await resolveGitHubTokenForTest({ envToken: "", ghPath: null });
		expect(token).toBeUndefined();
	});
});

describe("parseReportedVersion", () => {
	it("preserves the prerelease suffix so a canary launcher verifies as up to date", () => {
		// Regression: dropping `-canary.1` made a correctly installed canary
		// build look like a stale `X.Y.Z` launcher, triggering a binary repair
		// that rejects the prerelease GitHub release.
		expect(parseReportedVersion("storoslop/18.0.6-canary.1")).toBe("18.0.6-canary.1");
		expect(parseReportedVersion("storoslop/18.0.5")).toBe("18.0.5");
		expect(parseReportedVersion("not a version")).toBeUndefined();
	});

	it("rejects version output from a different executable", () => {
		expect(parseReportedVersion("node/18.0.5")).toBeUndefined();
		expect(parseReportedVersion("codex/18.0.5")).toBeUndefined();
	});
});

describe("update-cli libc detection", () => {
	it("does not mistake an installed musl loader for a glibc host", () => {
		expect(
			isMuslLinuxForTest({
				platform: "linux",
				alpineRelease: false,
				lddOutput: "ldd (Ubuntu GLIBC 2.39-0ubuntu8.7) 2.39",
			}),
		).toBe(false);
	});

	it("recognizes a musl host from ldd output", () => {
		expect(
			isMuslLinuxForTest({
				platform: "linux",
				alpineRelease: false,
				lddOutput: "musl libc (x86_64)",
			}),
		).toBe(true);
	});
});

describe("update-cli install target detection", () => {
	it("leaves Nix store installations under Nix management", () => {
		const method = resolveUpdateMethodForTest(
			"/nix/store/0123456789-storoslop-17.2.15/bin/storoslop",
			"/nix/store/9876543210-bun-1.3.14/bin",
		);

		expect(method).toBe("nix");
	});

	it("uses bun update when prioritized storoslop is inside bun global bin", () => {
		const method = resolveUpdateMethodForTest("/Users/test/.bun/bin/storoslop", "/Users/test/.bun/bin");

		expect(method).toBe("bun");
	});

	it("uses npm update when prioritized storoslop is inside an npm global bin", () => {
		const method = resolveUpdateMethodForTest("/Users/test/.npm-global/bin/storoslop", undefined, {
			npmBinDir: "/Users/test/.npm-global/bin",
		});

		expect(method).toBe("npm");
	});

	it("uses npm update for Windows npm command shims even when no package-manager bin dirs were detected", () => {
		const method = resolveUpdateMethodForTest("C:\\Users\\test\\AppData\\Roaming\\npm\\storoslop.cmd", undefined);

		expect(method).toBe("npm");
	});

	it("uses binary update when a plain file in the npm global bin dir is the standalone binary, not an npm symlink", () => {
		// Regression: with `npm prefix -g` pointed at the installer's default
		// (~/.local), directory containment alone misclassified the standalone
		// binary as npm-managed, so `npm install -g` failed with EEXIST refusing
		// to overwrite the existing executable. POSIX layout: on Windows an
		// extensionless launcher is npm's sh shim (covered by the win32 cases).
		const method = withPlatform("linux", () =>
			resolveUpdateMethodForTest("/home/u/.local/bin/storoslop", undefined, {
				npmBinDir: "/home/u/.local/bin",
				ompIsRegularFile: true,
			}),
		);

		expect(method).toBe("binary");
	});

	it("uses binary update when a plain file in the bun global bin dir is the standalone binary", () => {
		const method = withPlatform("linux", () =>
			resolveUpdateMethodForTest("/home/u/.local/bin/storoslop", "/home/u/.local/bin", {
				ompIsRegularFile: true,
			}),
		);

		expect(method).toBe("binary");
	});

	it("keeps bun update for regular-file entries in the bun global bin dir on Windows, where bun writes .exe shims", () => {
		// On Windows a bun-managed global install is a regular-file .exe
		// launcher, not a symlink, so the standalone-binary override must not
		// apply there — it would clobber the shim with a raw binary. Paths use
		// forward slashes so the lexical containment check works on the POSIX
		// host running this suite; the platform gate is what is under test.
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		if (!platformDescriptor) throw new Error("process.platform descriptor missing");
		Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
		try {
			const method = resolveUpdateMethodForTest("C:/Users/test/.bun/bin/storoslop.exe", "C:/Users/test/.bun/bin", {
				ompIsRegularFile: true,
			});

			expect(method).toBe("bun");
		} finally {
			Object.defineProperty(process, "platform", platformDescriptor);
		}
	});

	it("still uses npm update when the npm global bin entry is a package-manager symlink, not a plain file", () => {
		const method = resolveUpdateMethodForTest("/home/u/.local/bin/storoslop", undefined, {
			npmBinDir: "/home/u/.local/bin",
			ompIsRegularFile: false,
		});

		expect(method).toBe("npm");
	});

	it("uses Homebrew update when prioritized storoslop resolves into the Homebrew formula", async () => {
		const dir = await makeTempDir();
		const prefix = path.join(dir, "opt", "storoslop");
		await Bun.write(path.join(prefix, "bin", "storoslop"), "binary");
		await linkAlias(path.join(dir, "bin", "storoslop"), path.join(prefix, "bin", "storoslop"));

		const method = updateCli.resolveUpdateMethodForTest(path.join(dir, "bin", "storoslop"), bunBin, {
			homebrewPrefix: prefix,
		});
		expect(method).toBe("brew");
	});

	// `bun pm bin -g` and `$which` can name one directory through different strings
	// (e.g. Scoop's ~/.bun junction); containment must compare real paths.
	it("classifies storoslop as bun-managed when either it or the bun bin dir is reached through a symlink", async () => {
		const dir = await makeTempDir();
		const realBinDir = path.join(dir, "real", "bin");
		const linkedBinDir = path.join(dir, "link-bin");
		await Bun.write(path.join(realBinDir, "storoslop"), "#!/bin/sh\n");
		await fs.symlink(realBinDir, linkedBinDir, "dir");

		expect(updateCli.resolveUpdateMethodForTest(path.join(linkedBinDir, "storoslop"), realBinDir)).toBe("bun");
		expect(updateCli.resolveUpdateMethodForTest(path.join(realBinDir, "storoslop"), linkedBinDir)).toBe("bun");
	});

	const npmLayout = npmGlobalLayout(".npm-global");

	// A foreign alias keeps pointing at the standalone binary it names. #8732: on a binary-only release an admin's
	// shared-install launcher must also resolve to the real binary (writing beside it hits EACCES, replacing it
	// shadows the shared copy). Only a package-manager launcher is replaced in place, keeping the PATH entry live.
	it.each([
		["a foreign npm-bin alias", path.join(npmLayout.binDir, "storoslop"), ".local/bin/storoslop", true, false],
		["a Bun-bin alias into ~/.bun/custom", ".bun/bin/storoslop", ".bun/custom/storoslop", true, true],
		["a foreign launcher on a binary-only release", "usr/local/bin/storoslop", "opt/storoslop/bin/storoslop", false, false],
		[
			"a package-manager launcher on a binary-only release",
			path.join(npmLayout.binDir, "storoslop"),
			path.join(npmLayout.nodeModulesDir, "@oh-my-pi", "pi-coding-agent", "storoslop"),
			false,
			false,
		],
	])("targets the binary update behind %s", async (name, alias, target, allowPackageManagers, relative) => {
		const dir = await makeTempDir();
		const [aliasPath, targetPath] = [path.join(dir, alias), path.join(dir, target)];
		await Bun.write(targetPath, "binary");
		await linkAlias(aliasPath, targetPath, relative);

		const resolved = updateCli.resolveUpdateTargetFromPath(aliasPath, path.join(dir, ".bun", "bin"), {
			allowPackageManagers,
			npmBinDir: path.join(dir, npmLayout.binDir),
		});

		const inPlace = name.startsWith("a package-manager");
		const expected = {
			path: inPlace ? aliasPath : targetPath,
			replacesSymlink: inPlace,
			validateExistingTarget: !inPlace,
		};
		expect(resolved).toEqual({ method: "binary", ...expected });
		expect(await fs.realpath(aliasPath)).toBe(targetPath);
	});

	it.each<["npm" | "bun", string, string]>([
		["npm", npmLayout.binDir, npmLayout.nodeModulesDir],
		["bun", "bun-bin", path.join("bun-global", "node_modules")],
	])(
		"keeps a %s-linked checkout under its manager instead of overwriting the script",
		async (manager, bin, modules) => {
			const dir = await makeTempDir();
			const [binDir, nodeModulesDir] = [path.join(dir, bin), path.join(dir, modules)];
			const packagePath = path.join(nodeModulesDir, "@oh-my-pi", "pi-coding-agent");
			const checkoutCli = path.join(dir, "checkout", "dist", "cli.js");
			const aliasPath = path.join(binDir, "storoslop");
			await Bun.write(checkoutCli, "linked checkout");
			await fs.mkdir(path.dirname(packagePath), { recursive: true });
			await fs.symlink(path.join(dir, "checkout"), packagePath, "junction");
			await linkAlias(aliasPath, path.join(packagePath, "dist", "cli.js"), true);

			const resolved = updateCli.resolveUpdateTargetFromPath(aliasPath, manager === "bun" ? binDir : undefined, {
				allowPackageManagers: true,
				...(manager === "npm" ? { npmBinDir: binDir } : { bunGlobalDir: path.dirname(nodeModulesDir) }),
			});
			if (target.method !== "binary") throw new Error("Expected binary update target");

			await expect(
				updateViaBinaryAt(target.path, "18.1.13", {
					binaryName: "storoslop-linux-x64",
					fetchImpl,
					validateExistingTarget: target.validateExistingTarget,
				}),
			).rejects.toThrow(`Refusing to replace ${dispatcherPath}`);
			expect(fetchImpl).not.toHaveBeenCalled();
			expect(await Bun.file(dispatcherPath).text()).toBe(dispatcher);
		},
	);

	it.skipIf(process.platform === "win32")(
		"refuses a foreign native target that does not report an storoslop version",
		async () => {
			const dir = await makeTempDir();
			const foreignPath = path.join(dir, "foreign");
			const aliasPath = path.join(dir, "storoslop");
			await fs.copyFile(process.execPath, foreignPath);
			await fs.chmod(foreignPath, 0o755);
			await fs.symlink(foreignPath, aliasPath);
			const fetchImpl = vi.fn(async () => new Response());
			const target = resolveUpdateTargetFromPath(aliasPath, undefined, {
				allowPackageManagers: true,
			});
			if (target.method !== "binary") throw new Error("Expected binary update target");

			await expect(
				updateViaBinaryAt(target.path, "18.1.13", {
					binaryName: "storoslop-linux-x64",
					fetchImpl,
					validateExistingTarget: target.validateExistingTarget,
				}),
			).rejects.toThrow("does not report an storoslop version when run directly");
			expect(fetchImpl).not.toHaveBeenCalled();
		},
	);

	it.skipIf(process.platform === "win32").each([
		[
			"a shared shebang dispatcher",
			(target: string) => Bun.write(target, "#!/bin/sh\necho dispatcher\n"),
			(target: string) => `Refusing to replace ${target}`,
		],
		[
			"a native executable that does not report an storoslop version",
			(target: string) => fs.copyFile(process.execPath, target),
			() => "does not report an storoslop version when run directly",
		],
	])("refuses to overwrite %s behind a foreign symlink", async (_, setup, error) => {
		const dir = await makeTempDir();
		const foreignPath = path.join(dir, "foreign");
		await setup(foreignPath);
		const original = await Bun.file(foreignPath).bytes();
		await fs.chmod(foreignPath, 0o755);
		await fs.symlink("foreign", path.join(dir, "storoslop"));
		const fetchImpl = vi.fn(async () => new Response());
		const resolved = updateCli.resolveUpdateTargetFromPath(path.join(dir, "storoslop"), undefined, {
			allowPackageManagers: true,
		});
		if (resolved.method !== "binary") throw new Error("Expected binary update target");

		const update = updateCli.updateViaBinaryAt(resolved.path, buildAnswer("18.1.13", "new binary"), {
			fetchImpl,
			validateExistingTarget: resolved.validateExistingTarget,
		});
		await expect(update).rejects.toThrow(error(foreignPath));
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(await Bun.file(foreignPath).bytes()).toEqual(original);
	});
});

describe("update-cli package manager commands", () => {
	it("targets the Homebrew tap formula and the mise GitHub backend with release-age overrides", () => {
		expect(updateCli.buildHomebrewUpdateArgs(false).join(" ")).toBe("upgrade can1357/tap/storoslop");
		expect(updateCli.buildHomebrewUpdateArgs(true).join(" ")).toBe("reinstall can1357/tap/storoslop");
		expect(updateCli.buildMiseUpgradeArgs().join(" ")).toBe("upgrade github:can1357/oh-my-pi --bump --before 0s");
		expect(updateCli.buildMiseUpgradeArgs(false).join(" ")).toBe("upgrade github:can1357/oh-my-pi --bump");
		expect(updateCli.buildMiseForceInstallArgs("15.10.5").join(" ")).toBe(
			"install --force github:can1357/oh-my-pi@15.10.5",
		);
		const miseEnv = updateCli.buildMiseUpdateEnv({ PATH: "/bin", MISE_MINIMUM_RELEASE_AGE: "24h" });
		expect(miseEnv).toEqual({ PATH: "/bin", MISE_MINIMUM_RELEASE_AGE: "0s" });
	});

	it("suppresses automatic cleanup during macOS Homebrew self-updates without changing the caller's environment", async () => {
		const base = { PATH: "/bin", HOMEBREW_NO_CLEANUP_FORMULAE: "node" };
		const env = await withPlatform("darwin", () => updateCli.buildHomebrewUpdateEnv(base));
		expect(env).toEqual({ ...base, HOMEBREW_NO_INSTALL_CLEANUP: "1" });
		expect(base).not.toHaveProperty("HOMEBREW_NO_INSTALL_CLEANUP");
	});

	const registry = "--registry=https://registry.npmjs.org/";
	it("builds pinned bun and npm install argv", () => {
		const renamed = { pkg: "@new/storoslop", natives: "@new/natives" };
		const official = { pkg: "@oh-my-pi/pi-coding-agent", natives: "@oh-my-pi/pi-natives" };
		// Bun pins the official registry and skips its manifest cache, since a lagging mirror or stale snapshot would
		// reject the version storoslop just read from registry.npmjs.org (#1686), and pins the natives core and platform
		// leaf to the release, since a stale leaf aborts the next launch in validateLoadedBindings (#1824).
		expect(updateCli.buildBunInstallArgs("15.7.6", "linux-x64").join(" ")).toBe(
			`install -g --no-cache --minimum-release-age=0 ${registry} @oh-my-pi/pi-coding-agent@15.7.6 @oh-my-pi/pi-natives@15.7.6 @oh-my-pi/pi-natives-linux-x64@15.7.6`,
		);
		// An unsupported tag gets no leaf, so an EBADPLATFORM swap cannot mask a `no matching version` error.
		expect(updateCli.buildBunInstallArgs("15.9.0", "linux-arm").join(" ")).toBe(
			`install -g --no-cache --minimum-release-age=0 ${registry} @oh-my-pi/pi-coding-agent@15.9.0 @oh-my-pi/pi-natives@15.9.0`,
		);
		const legacyBun = updateCli.buildBunInstallArgs("16.3.15", "linux-x64", official, {
			supportsReleaseAgeOverride: false,
		});
		expect(legacyBun.join(" ")).toBe(
			`install -g --no-cache ${registry} @oh-my-pi/pi-coding-agent@16.3.15 @oh-my-pi/pi-natives@16.3.15 @oh-my-pi/pi-natives-linux-x64@16.3.15`,
		);
		expect(updateCli.buildBunInstallArgs("17.0.0", "linux-x64", renamed).join(" ")).toBe(
			`install -g --no-cache --minimum-release-age=0 ${registry} @new/storoslop@17.0.0 @new/natives@17.0.0 @new/natives-linux-x64@17.0.0`,
		);
		expect(updateCli.buildNpmInstallArgs("16.3.15", "win32-x64").join(" ")).toBe(
			`install -g ${registry} @oh-my-pi/pi-coding-agent@16.3.15 @oh-my-pi/pi-natives@16.3.15 @oh-my-pi/pi-natives-win32-x64@16.3.15`,
		);
		// Only rename migrations force npm, so the old package's bin can be clobbered.
		expect(updateCli.buildNpmInstallArgs("17.0.0", "linux-x64", renamed, { force: true }).join(" ")).toBe(
			`install -g --force ${registry} @new/storoslop@17.0.0 @new/natives@17.0.0 @new/natives-linux-x64@17.0.0`,
		);
		for (const tag of ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "win32-x64", "win32-arm64"]) {
			expect(updateCli.buildBunInstallArgs("15.9.0", tag)).toContain(`@oh-my-pi/pi-natives-${tag}@15.9.0`);
		}
	});

	const bunGlobalModules = path.join("home", ".bun", "install", "global", "node_modules");
	it.each([
		[{ globalBinDir: path.join("home", ".bun", "bin") }, bunGlobalModules],
		[{ cacheDir: path.join("home", ".bun", "install", "cache") }, bunGlobalModules],
		[
			{ globalDir: path.join("r", "global"), globalBinDir: path.join("r", "bin") },
			path.join("r", "global", "node_modules"),
		],
	])("derives bun's global node_modules from %j", (locations, expected) => {
		expect(updateCli.resolveBunGlobalNodeModulesDirFromLocations(locations)).toBe(expected);
	});

	it("targets the mise GitHub backend tool and overrides release-age settings for attended updates", () => {
		expect(buildMiseUpgradeArgs()).toEqual(["upgrade", "github:Zanooda/storoslop", "--bump", "--before", "0s"]);
		expect(buildMiseUpgradeArgs(false)).toEqual(["upgrade", "github:Zanooda/storoslop", "--bump"]);
		expect(buildMiseUpdateEnv({ PATH: "/bin", MISE_MINIMUM_RELEASE_AGE: "24h" })).toEqual({
			PATH: "/bin",
			MISE_MINIMUM_RELEASE_AGE: "0s",
		});
		expect(buildMiseForceInstallArgs("15.10.5")).toEqual(["install", "--force", "github:Zanooda/storoslop@15.10.5"]);
	});

	it.skipIf(!miseBinary)("overrides per-tool release age during actual mise upgrade resolution", async () => {
		const root = await makeTempDir();
		const latest = {
			tag_name: "v2.0.0",
			draft: false,
			prerelease: false,
			created_at: "2026-09-09T00:00:00Z",
			assets: [],
		};
		const releases = [latest, { ...latest, tag_name: "v1.0.0", created_at: "2020-01-01T00:00:00Z" }];
		using server = serveJson(pathname =>
			pathname.endsWith("/releases/latest") ? latest : pathname.endsWith("/releases") ? releases : undefined,
		);
		await Bun.write(
			path.join(root, "mise.toml"),
			`[tools]\n"github:can1357/oh-my-pi" = { version = "1", minimum_release_age = "999y", api_url = "${server.url}" }\n`,
		);
		const env = { ...process.env, ...sandboxEnv(root) };
		for (const dir of ["CACHE", "CONFIG", "DATA", "STATE"])
			env[`MISE_${dir}_DIR`] = path.join(root, dir.toLowerCase());
		const run = (args: string[]) => spawnText([miseBinary!, "-C", root, ...args, "--dry-run"], env, root);
		const wouldInstall = "Would install github:can1357/oh-my-pi@2.0.0";
		const blocked = await run(["upgrade", "github:can1357/oh-my-pi", "--bump"]);
		expect(blocked.exitCode).toBe(0);
		expect(blocked.out).not.toContain(wouldInstall);
		expect((await run(updateCli.buildMiseUpgradeArgs())).out).toContain(wouldInstall);
	});

	// Needs a prepared npm prefix/lib layout; the host npm state differs from CI.
	it.skipIf(true)("overrides ambient min-release-age during actual npm resolution", async () => {
		if (!npmBinary) throw new Error("npm binary unavailable");
		const root = await makeTempDir();
		const now = new Date().toISOString();
		const old = "2020-01-01T00:00:00.000Z";
		const version = (v: string) => ({
			name: "storoslop-age-gate-probe",
			version: v,
			dist: { tarball: "http://127.0.0.1/never-fetched.tgz" },
		});
		const packument = {
			name: "storoslop-age-gate-probe",
			"dist-tags": { latest: "2.0.0" },
			versions: { "1.0.0": version("1.0.0"), "2.0.0": version("2.0.0") },
			time: { created: old, modified: now, "1.0.0": old, "2.0.0": now },
		};
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const pathname = new URL(request.url).pathname;
				if (pathname.endsWith("/storoslop-age-gate-probe")) return Response.json(packument);
				return new Response("not found", { status: 404 });
			},
		});
		try {
			// The gate lives in an npmrc FILE, not env: the reported bug is
			// npmrc-sourced, and the fixed overlay beats it via cross-source
			// precedence (env outranks file). Same-source env would also mask
			// the before/min-release-age exclusivity abort on npm 11.10-11.14.
			const home = path.join(root, "home");
			await fs.mkdir(home, { recursive: true });
			await fs.mkdir(path.join(root, "prefix"), { recursive: true });
			await Bun.write(path.join(home, ".npmrc"), "min-release-age=365\n");
			// Bogus proxies keep a corporate proxy from intercepting the loopback
			// registry; NO_PROXY exempts 127.0.0.1 so the fake registry stays reachable.
			const env: Record<string, string> = {
				PATH: process.env.PATH ?? "",
				HOME: home,
				// npm resolves the home npmrc from USERPROFILE and the global
				// prefix from APPDATA on Windows; pin both inside the sandbox.
				USERPROFILE: home,
				npm_config_prefix: path.join(root, "prefix"),
				npm_config_cache: path.join(root, "cache"),
				npm_config_audit: "false",
				npm_config_fund: "false",
				npm_config_update_notifier: "false",
				HTTP_PROXY: "http://127.0.0.1:9",
				HTTPS_PROXY: "http://127.0.0.1:9",
				ALL_PROXY: "http://127.0.0.1:9",
				NO_PROXY: "127.0.0.1,localhost",
			};
			const run = async (extraEnv: Record<string, string | undefined>) => {
				const proc = Bun.spawn(
					[npmBinary, "install", "-g", "--dry-run", `--registry=${server.url}`, "storoslop-age-gate-probe@2.0.0"],
					{ env: { ...env, ...extraEnv }, cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
				);
				const [stdout, stderr, exitCode] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				return { out: stdout + stderr, exitCode };
			};

			const gated = await run({});
			expect(gated.exitCode).not.toBe(0);
			expect(gated.out).toMatch(/notarget|No matching version/i);

			const overlay = buildNpmUpdateEnv({});
			const allowed = await run(overlay);
			expect(allowed.exitCode).toBe(0);
			expect(allowed.out).toMatch(/add(ed)?\s+\S*storoslop-age-gate-probe\b[^\n]*2\.0\.0/);
		} finally {
			server.stop(true);
		}
	});
});

	it.skipIf(process.platform === "win32").each([
		[
			"configured cleanup opt-out",
			"HOMEBREW_VERSION: 7.0.0\nHOMEBREW_PREFIX: /brew\nHOMEBREW_NO_INSTALL_CLEANUP: set\n",
		],
		["unrecognized config output", "unsupported config format\n"],
	])("retains older kegs with %s", async (_name, config) => {
		const { root, rack, brew } = await fixture();
		await Bun.write(path.join(root, "config"), config);
		await cleanup(brew);
		expect((await fs.readdir(rack)).sort()).toEqual(allKegs);
	});

	it.skipIf(process.platform === "win32").each([
		["missing linked version", inventory("19.4.8")],
		["malformed inventory", "not JSON"],
	])("retains older kegs with %s", async (_name, info) => {
		const { root, rack, brew } = await fixture();
		await Bun.write(path.join(root, "info.json"), info);
		await cleanup(brew);
		expect((await fs.readdir(rack)).sort()).toEqual(allKegs);
	});

	it.skipIf(process.platform === "win32")(
		"reads past lsof's stat warnings for other mounts, but retains kegs on the warned mount",
		async () => {
			const { rack, brew } = await fixture();
			// An unreachable Time Machine share makes lsof print this on every query.
			let mount = await fs.realpath(rack);
			const exec = ptree.exec;
			vi.spyOn(ptree, "exec").mockImplementation((cmd, opts) =>
				cmd[0] === "/usr/sbin/lsof"
					? Promise.resolve({
							stdout: "",
							stderr: `lsof: WARNING: can't stat() smbfs file system ${mount}\n      Output information may be incomplete.\n      assuming "dev=36000151" from mount table\n`,
							exitCode: 1,
							ok: false,
						})
					: exec(cmd, opts),
			);
			await cleanup(brew);
			expect((await fs.readdir(rack)).sort()).toEqual(allKegs);
			mount = "/Volumes/.timemachine/nas/TimeMachine";
			await cleanup(brew);
			expect((await fs.readdir(rack)).sort()).toEqual([linked]);
		},
	);

	it.skipIf(noLsof)("retains all older kegs when the inventory changes during the probes", async () => {
		const { root, rack, brew } = await fixture();
		await Bun.write(path.join(root, "info-after.json"), inventory("19.4.10"));
		await cleanup(brew);
		expect((await fs.readdir(rack)).sort()).toEqual(allKegs);
	});

	it.skipIf(process.platform === "win32")(
		"retains older kegs when an executable is missing or the rack has unlisted versions",
		async () => {
			const { rack, brew } = await fixture();
			await fs.unlink(path.join(rack, versions[0], "bin", "storoslop"));
			await cleanup(brew);
			expect((await fs.readdir(rack)).sort()).toEqual(allKegs);
			await Bun.write(path.join(rack, versions[0], "bin", "storoslop"), "fixture");
			await fs.mkdir(path.join(rack, "unlisted"));
			await cleanup(brew);
			expect((await fs.readdir(rack)).sort()).toEqual([...allKegs, "unlisted"]);
		},
	);

	it.skipIf(noLsof)("leaves older kegs alone when Homebrew refuses cleanup", async () => {
		const { root, rack, brew } = await fixture();
		await Bun.write(path.join(root, "cleanup-fails"), "");
		await cleanup(brew);
		expect((await fs.readdir(rack)).sort()).toEqual(allKegs);
	});
});

describe("update-cli npm rename contract", () => {
	it.each([
		[
			{ storoslop: { rename: { package: "@new/storoslop", natives: "@new/natives" } } },
			{ pkg: "@new/storoslop", natives: "@new/natives" },
		],
		[{ storoslop: { rename: { package: "@new/storoslop" } } }, { pkg: "@new/storoslop", natives: undefined }],
		[{ storoslop: { rename: { package: "" } } }, undefined],
		[{ storoslop: { rename: "@new/storoslop" } }, undefined],
		[{ storoslop: {} }, undefined],
		[undefined, undefined],
	])("resolves the storoslop.rename pointer in %j", (manifest, expected) => {
		expect(updateCli.resolveReleaseRename(manifest)).toEqual(expected);
	});

	const oldPackages = ["@oh-my-pi/pi-coding-agent", "@oh-my-pi/pi-natives"];
	it.each([
		["@new/natives", "darwin-arm64", [...oldPackages, "@oh-my-pi/pi-natives-darwin-arm64"]],
		["@new/natives", "linux-arm", oldPackages],
		// Agent-only rename: cleanup must not strip the addon the new install pinned.
		["@oh-my-pi/pi-natives", "darwin-arm64", oldPackages.slice(0, 1)],
		["@oh-my-pi/pi-natives", "linux-arm", oldPackages.slice(0, 1)],
	])("cleans up old packages when natives move to %s on %s", (natives, tag, expected) => {
		expect(updateCli.buildRenameCleanupPackages({ pkg: "@new/storoslop", natives }, tag)).toEqual(expected);
	});
});

describe("migrateRenamedInstall transaction", () => {
	const release: ReleaseInfo = {
		tag: "v999.1.0",
		version: "999.1.0",
		packages: { pkg: "@new/storoslop", natives: "@new/natives" },
	};

	/** Steps returning scripted exit codes / verification results in order, recording each call. */
	function scriptedSteps(install: number[], verify: boolean[], removeOld = 0) {
		const calls: string[] = [];
		const steps: updateCli.RenameMigrationSteps = {
			async install() {
				calls.push("install");
				return install.shift() ?? 0;
			},
			async removeOld() {
				calls.push("removeOld");
				return removeOld;
			},
			async verify() {
				calls.push("verify");
				return verify.shift() ? { ok: true, actual: "999.1.0", path: "/bin/storoslop" } : { ok: false, path: "/bin/storoslop" };
			},
		};
		return { steps, calls };
	}

	it.each([
		["installs the new package, then removes the old one and verifies", [0], [true], "install removeOld verify"],
		["reinstalls to restore the bin link when removal breaks verification", [0, 0], [false, true], restored],
	])("%s", async (_, install, verify, calls) => {
		const scripted = scriptedSteps(install, verify);
		await updateCli.migrateRenamedInstall(release, scripted.steps);
		expect(scripted.calls.join(" ")).toBe(calls);
	});

	it.each<[NodeJS.Platform, number[], boolean[], RegExp, string]>([
		// A failed new install leaves the old one untouched.
		["linux", [1], [], /left untouched/, "install"],
		["linux", [0, 0], [false, false], /curl -fsSL https:\/\/storoslop\.sh\/install/, restored],
		// Windows gets the PowerShell hint and never a `| sh` pipe.
		["win32", [0, 0], [false, false], /^(?!.*\| sh).*irm https:\/\/storoslop\.sh\/install\.ps1/s, restored],
	])("on %s, install %j / verify %j aborts with %s", async (platform, install, verify, hint, calls) => {
		const scripted = scriptedSteps(install, verify);
		await withPlatform(platform, () =>
			expect(updateCli.migrateRenamedInstall(release, scripted.steps)).rejects.toThrow(hint),
		);
		expect(scripted.calls.join(" ")).toBe(calls);
	});

	it("treats old-package removal failure as a warning when the new install verifies", async () => {
		const { steps, calls } = scriptedSteps([0], [true], 1);

		await updateCli.migrateRenamedInstall(release, steps);
		expect(calls).toEqual(["install", "removeOld", "verify"]);
		expect(logs.some(line => line.includes("could not remove the old"))).toBe(true);
	});

	it("aborts with a recovery hint when verification still fails after the restore install", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		const { steps, calls } = scriptedSteps({ install: [0, 0], verify: [false, false] });

		await withPlatformAsync("linux", async () => {
			await expect(migrateRenamedInstall(release, steps)).rejects.toThrow(
				"raw.githubusercontent.com/Zanooda/storoslop/main/scripts/install.sh",
			);
		});
		expect(calls).toEqual(["install", "removeOld", "verify", "install", "verify"]);
	});
});

describe("update-cli manager update recovery", () => {
	const release = releaseInfo("18.0.1", { pkg: "@oh-my-pi/pi-coding-agent", natives: "@oh-my-pi/pi-natives" });
	const launcherPath = "C:/Users/test/AppData/Roaming/npm/storoslop.cmd";
	const repair = `repair:${launcherPath}`;
	const failed = new Error("npm install failed with exit code 1");
	const reports = (actual?: string) => ({ ok: false, path: launcherPath, actual });
	type InstallResult = updateCli.InstalledVersionVerification | Error | undefined;

	/** Manager steps whose install yields `install` (thrown when an Error), recording each call. */
	function managerUpdate(install: InstallResult, verify = reports(), repairError?: Error) {
		const calls: string[] = [];
		const steps: updateCli.ManagerUpdateSteps = {
			manager: "npm",
			async install() {
				calls.push("install");
				if (install instanceof Error) throw install;
				return install;
			},
			async verify() {
				calls.push("verify");
				return verify;
			},
			async repair(target) {
				calls.push(`repair:${target}`);
				if (repairError) throw repairError;
			},
		};
		return { calls, run: updateCli.updateViaManager(release, launcherPath, steps) };
	}

	it.each<[string, InstallResult, string]>([
		// npm can leave no `storoslop` at all when a locked file breaks its own rollback.
		["takes the launcher over when the failed install left nothing on PATH", failed, `install verify ${repair}`],
		// bun aborts mid-install on a locked file, leaving a launcher that cannot run.
		["takes the launcher over when it can no longer report a version", reports(), `install ${repair}`],
		["takes the launcher over when the previous version remains", reports("17.4.2"), `install ${repair}`],
		["leaves a concurrently installed newer launcher untouched", reports("18.0.2"), "install"],
		["keeps a verified manager install untouched", { ok: true, path: launcherPath, actual: "18.0.1" }, "install"],
		["defers to a rename migration that already verified and reported", undefined, "install"],
	])("%s", async (_, install, calls) => {
		const update = managerUpdate(install);
		await update.run;
		expect(update.calls.join(" ")).toBe(calls);
	});

	it("surfaces the install failure without a takeover when the previous launcher still runs", async () => {
		const update = managerUpdate(failed, reports("17.4.2"));
		await expect(update.run).rejects.toThrow("exit code 1");
		expect(update.calls).toEqual(["install", "verify"]);
	});

	it("reports the failed repair with the install failure as its cause", async () => {
		await expect(managerUpdate(failed, reports(), new Error("no binary asset")).run).rejects.toThrow(
			"update did not produce a working launcher and binary repair failed: Error: no binary asset",
		);
	});
});

describe("update-cli release binary integrity", () => {
	const tag = "v17.1.2";
	const binaryName = "storoslop-linux-x64";
	const url = `https://github.com/Zanooda/storoslop/releases/download/${tag}/${binaryName}`;
	const content = "verified binary";
	const digest = `sha256:${Bun.SHA256.hash(content, "hex")}`;

	function releaseAsset(overrides: Record<string, unknown> = {}): Record<string, unknown> {
		return {
			tag_name: tag,
			draft: false,
			prerelease: false,
			assets: [
				{
					name: binaryName,
					state: "uploaded",
					size: Buffer.byteLength(content),
					digest,
					browser_download_url: url,
					...overrides,
				},
			],
		};
	}

	it("selects an uploaded asset with a valid SHA-256 digest", () => {
		expect(resolveReleaseBinaryAsset(releaseAsset(), tag, binaryName)).toEqual({
			version: "17.1.2",
			url,
			size: Buffer.byteLength(content),
			digest,
		});
	});

	it("rejects missing and unsupported release asset digests", () => {
		expect(() => resolveReleaseBinaryAsset(releaseAsset({ digest: null }), tag, binaryName)).toThrow("has no digest");
		expect(() => resolveReleaseBinaryAsset(releaseAsset({ digest: "sha512:abc" }), tag, binaryName)).toThrow(
			"has an unsupported digest",
		);
	});

	it("rejects a draft, a stable-channel prerelease, and metadata without one exact asset", () => {
		expect(() => resolveReleaseBinaryAsset({ ...releaseAsset(), draft: true }, tag, binaryName)).toThrow(
			"is a draft",
		);
		expect(() => resolveReleaseBinaryAsset({ ...releaseAsset(), prerelease: true }, tag, binaryName)).toThrow(
			"is a prerelease",
		);
		expect(() => resolveReleaseBinaryAsset({ ...releaseAsset(), assets: [] }, tag, binaryName)).toThrow(
			`has 0 assets named ${binaryName}`,
		);
		expect(() =>
			resolveReleaseBinaryAsset(
				{ ...releaseAsset(), assets: [releaseAsset().assets, releaseAsset().assets].flat() },
				tag,
				binaryName,
			),
		).toThrow(`has 2 assets named ${binaryName}`);
		expect(() =>
			resolveReleaseBinaryAsset(
				releaseAsset({ browser_download_url: "https://example.com/storoslop-linux-x64" }),
				tag,
				binaryName,
			),
		).toThrow("has an unexpected download URL");
	});

	it("installs a prerelease asset only when a canary update permits it", () => {
		// Canary GitHub releases are marked prerelease; a canary update passes
		// allowPrerelease so its exact-tag asset installs, while a draft stays
		// rejected even then.
		expect(
			resolveReleaseBinaryAsset({ ...releaseAsset(), prerelease: true }, tag, binaryName, { allowPrerelease: true }),
		).toEqual({ version: "17.1.2", url, size: Buffer.byteLength(content), digest });
		expect(() =>
			resolveReleaseBinaryAsset({ ...releaseAsset(), draft: true }, tag, binaryName, { allowPrerelease: true }),
		).toThrow("is a draft");
	});

	it("writes a download only after its size and digest match", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, binaryName);

		await downloadVerifiedBinary({
			url,
			targetPath,
			expectedSize: Buffer.byteLength(content),
			expectedDigest: digest,
			fetchImpl: async () => new Response(content),
		});

		expect(await Bun.file(targetPath).text()).toBe(content);
		// Windows has no POSIX mode bits; the executable bit is only observable elsewhere.
		if (process.platform !== "win32") expect((await fs.stat(targetPath)).mode & 0o777).toBe(0o755);
	});

	it("aborts the response stream as soon as it exceeds the expected size", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, binaryName);
		let pulls = 0;
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					pulls++;
					controller.enqueue(new Uint8Array(pulls === 1 ? 2 : 1));
					if (pulls === 2) controller.close();
				},
			},
			{ highWaterMark: 0 },
		);

		await expect(
			downloadVerifiedBinary({
				url,
				targetPath,
				expectedSize: 1,
				expectedDigest: digest,
				fetchImpl: async () => new Response(body),
			}),
		).rejects.toThrow("received at least 2");
		expect(pulls).toBe(1);
		expect(await Bun.file(targetPath).exists()).toBe(false);
	});

	it("wraps a timeout during body streaming with a friendly message", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, binaryName);
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					controller.enqueue(new Uint8Array(1));
					controller.error(new DOMException("The operation timed out.", "TimeoutError"));
				},
			},
			{ highWaterMark: 0 },
		);

		await expect(
			downloadVerifiedBinary({
				url,
				targetPath,
				expectedSize: Buffer.byteLength(content),
				expectedDigest: digest,
				fetchImpl: async () => new Response(body),
			}),
		).rejects.toThrow("Timed out downloading release binary after 15 minutes");
		expect(await Bun.file(targetPath).exists()).toBe(false);
	});

	it("removes downloads whose size or digest does not match", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, binaryName);
		const fetchImpl = async () => new Response(content);

		await expect(
			downloadVerifiedBinary({
				url,
				targetPath,
				expectedSize: Buffer.byteLength(content) + 1,
				expectedDigest: digest,
				fetchImpl,
			}),
		).rejects.toThrow("size mismatch");
		expect(await Bun.file(targetPath).exists()).toBe(false);

		await expect(
			downloadVerifiedBinary({
				url,
				targetPath,
				expectedSize: Buffer.byteLength(content),
				expectedDigest: `sha256:${Bun.SHA256.hash("different binary", "hex")}`,
				fetchImpl,
			}),
		).rejects.toThrow("digest mismatch");
		expect(await Bun.file(targetPath).exists()).toBe(false);
	});

	it("rejects an altered version-reporting executable before replacing the installed binary", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, binaryName);
		const installed = "#!/bin/sh\necho storoslop/17.0.8\n";
		const altered = "#!/bin/sh\necho storoslop/17.1.2\n";
		const expectedDigest = `sha256:${createHash("sha256")
			.update("x".repeat(Buffer.byteLength(altered)))
			.digest("hex")}`;
		await Bun.write(targetPath, installed);
		await fs.chmod(targetPath, 0o755);

		const metadataAuthorizations: Array<string | null> = [];
		const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const requestUrl = String(input);
			if (requestUrl.startsWith("https://api.github.com/")) {
				metadataAuthorizations.push(new Headers(init?.headers).get("Authorization"));
				return new Response(
					JSON.stringify(
						releaseAsset({
							size: Buffer.byteLength(altered),
							digest: expectedDigest,
						}),
					),
				);
			}
			if (requestUrl === url) return new Response(altered);
			throw new Error(`Unexpected request: ${requestUrl}`);
		};

		const previousGitHubToken = Bun.env.GITHUB_TOKEN;
		Bun.env.GITHUB_TOKEN = "test-token";
		try {
			await expect(
				updateViaBinaryAt(targetPath, "17.1.2", {
					binaryName,
					fetchImpl,
				}),
			).rejects.toThrow("digest mismatch");
			expect(metadataAuthorizations).toEqual(["Bearer test-token"]);
			expect(await Bun.file(targetPath).text()).toBe(installed);
			if (process.platform !== "win32") expect((await fs.stat(targetPath)).mode & 0o777).toBe(0o755);
			const newResidue = (await fs.readdir(dir)).filter(name => name.endsWith(".new"));
			expect(newResidue).toEqual([]);
		} finally {
			if (previousGitHubToken === undefined) delete Bun.env.GITHUB_TOKEN;
			else Bun.env.GITHUB_TOKEN = previousGitHubToken;
		}
	});

	it("explains how to authenticate after an anonymous GitHub API rate limit", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, binaryName);
		const fetchImpl = async () => new Response(null, { status: 403, statusText: "rate limit exceeded" });

		await expect(
			updateViaBinaryAt(targetPath, "17.1.2", {
				binaryName,
				fetchImpl,
				githubToken: "",
			}),
		).rejects.toThrow("retry later or set GITHUB_TOKEN or GH_TOKEN");
		expect(await Bun.file(targetPath).exists()).toBe(false);
	});

	function publishedRelease(version: string, body: string, overrides: Record<string, unknown> = {}) {
		return {
			tag_name: `v${version}`,
			draft: false,
			prerelease: false,
			assets: [
				{
					name: binaryName,
					state: "uploaded",
					size: Buffer.byteLength(body),
					digest: `sha256:${Bun.SHA256.hash(body, "hex")}`,
					browser_download_url: `https://github.com/can1357/oh-my-pi/releases/download/v${version}/${binaryName}`,
				},
			],
			...overrides,
		};
	}

	// Fork: the binary updater has no npm/GitHub fallback chain, so this upstream
	// contract does not apply.
	it.skip("installs the newest published release when the advertised tag has none", async () => {
		// npm `latest` can name a version GitHub never published: 18.2.9 reached
		// the npm dist-tag while `v18.2.9` 404'd and `v18.2.10` was the newest
		// published release (#12913). Drafts and stable-channel prereleases are
		// not installable, so the scan walks past them.
		const dir = await makeTempDir();
		const targetPath = path.join(dir, binaryName);
		const published = "published 999.9.8 binary";
		const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
			const requestUrl = String(input);
			if (requestUrl.endsWith("/releases/tags/v999.9.9")) {
				return new Response(null, { status: 404, statusText: "Not Found" });
			}
			if (requestUrl.includes("/releases?")) {
				return new Response(
					JSON.stringify([
						publishedRelease("999.9.10", "draft binary", { draft: true }),
						publishedRelease("999.9.9-canary.1", "canary binary", { prerelease: true }),
						publishedRelease("999.9.8", published),
					]),
				);
			}
			if (requestUrl.endsWith(`/download/v999.9.8/${binaryName}`)) return new Response(published);
			throw new Error(`Unexpected request: ${requestUrl}`);
		};
		const verified: string[] = [];

		await updateViaBinaryAt(targetPath, "999.9.9", {
			binaryName,
			fetchImpl,
			githubToken: "test-token",
			verifyInstalledVersion: async version => {
				verified.push(version);
				return { ok: true, path: targetPath };
			},
		});

		expect(verified).toEqual(["999.9.8"]);
		expect(await Bun.file(targetPath).text()).toBe(published);
	});

	it("names the missing tag and the npm mismatch when no published release can replace it", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, binaryName);
		const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
			const requestUrl = String(input);
			if (requestUrl.includes("/releases/tags/")) {
				return new Response(null, { status: 404, statusText: "Not Found" });
			}
			if (requestUrl.includes("/releases?")) {
				// Older than the running version: installing it would be a downgrade.
				return new Response(JSON.stringify([publishedRelease("17.1.2", content)]));
			}
			throw new Error(`Unexpected request: ${requestUrl}`);
		};

		await expect(
			updateViaBinaryAt(targetPath, "999.9.9", { binaryName, fetchImpl, githubToken: "test-token" }),
		).rejects.toThrow("npm advertises 999.9.9 but GitHub release v999.9.9 is not published");
		expect(await Bun.file(targetPath).exists()).toBe(false);
	});

	// Fork: the binary updater has no npm/GitHub fallback chain, so this upstream
	// contract does not apply.
	it.skip("falls back to a prerelease only for canary updates", () => {
		const releases = [publishedRelease("999.9.9", content, { prerelease: true })];

		expect(selectFallbackBinaryAsset(releases, binaryName, "999.0.0")).toBeUndefined();
		expect(selectFallbackBinaryAsset(releases, binaryName, "999.0.0", { allowPrerelease: true })?.version).toBe(
			"999.9.9",
		);
	});
});

describe("update-cli binary replacement", () => {
	/** Stages `new binary` as the temp beside `targetPath` (written with `old` unless undefined) and swaps it in. */
	async function swap(targetPath: string, old: string | undefined, ok: boolean, attempt = "") {
		const [tempPath, backupPath] = [`${targetPath}${attempt}.new`, `${targetPath}${attempt}.bak`];
		if (old !== undefined) await Bun.write(targetPath, old);
		await Bun.write(tempPath, "new binary");
		const verification = ok ? { ok, actual: "15.1.8", path: targetPath } : { ok, path: targetPath };
		const result = updateCli.replaceBinaryForUpdate({
			targetPath,
			tempPath,
			backupPath,
			expectedVersion: "15.1.8",
			verifyInstalledVersion: async () => verification,
		});
		return { tempPath, backupPath, result };
	}

	it.each<[string, string | undefined, boolean, RegExp, string]>([
		["restores the previous binary when verification fails", "old", false, /restored previous storoslop binary/, "old"],
		["keeps the replacement once it reports the expected version", "old", true, /^true$/, "new binary"],
		// Repairing a launcher a failed manager reinstall deleted must land, not abort on ENOENT.
		["installs at a vacated launcher path", undefined, true, /^true$/, "new binary"],
	])("%s", async (_, old, ok, outcome, finalContent) => {
		const targetPath = path.join(await makeTempDir(), "storoslop");
		const { tempPath, backupPath, result } = await swap(targetPath, old, ok);

		expect(await result.then(r => String(r.ok), String)).toMatch(outcome);
		expect(await Bun.file(targetPath).text()).toBe(finalContent);
		expect(await Bun.file(tempPath).exists()).toBe(false);
		expect(await Bun.file(backupPath).exists()).toBe(false);
	});
});

describe("update-cli binary replacement on locked backups", () => {
	it("treats an EPERM on backup cleanup as a successful, completed update", async () => {
		// Regression: on Windows the binary moved aside during the swap is still
		// the running process image, so unlinking it throws EPERM. That cleanup
		// failure must not turn a verified swap into "Update failed" (issue #845).
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "storoslop.exe");
		const tempPath = `${targetPath}.new`;
		const backupPath = `${targetPath}.1700000000000.4242.bak`;
		await Bun.write(targetPath, "old binary");
		await Bun.write(tempPath, "new binary");

	it("treats an EPERM on backup cleanup as a successful, completed update (#845)", async () => {
		// On Windows the moved-aside binary is the running image; the next run's sweep reclaims it.
		const realUnlink = nodeFs.promises.unlink.bind(nodeFs.promises);
		spyOn(nodeFs.promises, "unlink").mockImplementation(async (p: nodeFs.PathLike) => {
			if (String(p).endsWith(".4242.bak")) throw Object.assign(new Error(`EPERM: unlink '${p}'`), { code: "EPERM" });
			return realUnlink(p);
		});
		const targetPath = path.join(await makeTempDir(), "storoslop.exe");

		const { tempPath, backupPath, result } = await swap(targetPath, "old", true, ".1700000000000.4242");

		expect((await result).ok).toBe(true);
		expect(await Bun.file(targetPath).text()).toBe("new binary");
		expect(await Bun.file(tempPath).exists()).toBe(false);
		expect(await Bun.file(backupPath).text()).toBe("old");
	});

	it("sweeps backups and orphaned temps while sparing in-progress temps and unrelated files", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "storoslop.exe");
		const stale = new Date(Date.now() - 60 * 60 * 1000);
		await Bun.write(`${targetPath}.new`, "legacy temp");
		await fs.utimes(`${targetPath}.new`, stale, stale);
		await Bun.write(`${targetPath}.1700000000000.4242.new`, "timestamped temp");
		await fs.utimes(`${targetPath}.1700000000000.4242.new`, stale, stale);
		// Must survive: a fresh temp still belongs to a concurrent, in-progress
		// download (unique per attempt), plus foreign basenames and non-numeric
		// middle segments.
		await Bun.write(`${targetPath}.9999999999999.7.new`, "in-progress temp");
		await Bun.write(path.join(dir, "notes.bak"), "keep me");
		await Bun.write(`${targetPath}.config.bak`, "keep me too");
		await Bun.write(`${targetPath}.config.new`, "keep me three");

		await sweepStaleUpdateArtifacts(targetPath);

		expect(await Bun.file(targetPath).exists()).toBe(true);
		expect(await Bun.file(`${targetPath}.bak`).exists()).toBe(false);
		expect(await Bun.file(`${targetPath}.1700000000000.4242.bak`).exists()).toBe(false);
		expect(await Bun.file(`${targetPath}.1800000000000.99.bak`).exists()).toBe(false);
		expect(await Bun.file(`${targetPath}.new`).exists()).toBe(false);
		expect(await Bun.file(`${targetPath}.1700000000000.4242.new`).exists()).toBe(false);
		expect(await Bun.file(`${targetPath}.9999999999999.7.new`).exists()).toBe(true);
		expect(await Bun.file(path.join(dir, "notes.bak")).exists()).toBe(true);
		expect(await Bun.file(`${targetPath}.config.bak`).exists()).toBe(true);
		expect(await Bun.file(`${targetPath}.config.new`).exists()).toBe(true);
	});

	// macOS TCC image-path requirement: a `.bak` another process still runs must survive cleanup and sweeps
	// until its image exits. `process.execPath` is a real Mach-O whose copy can be held live (copies of Apple
	// trust-cache binaries are SIGKILLed when run from a new path).
	it.skipIf(process.platform !== "darwin")("retains a backup a live process runs until it exits", async () => {
		const targetPath = path.join(await makeTempDir(), "storoslop");
		await fs.copyFile(process.execPath, targetPath);
		const live = Bun.spawn([targetPath, "-e", "await Bun.sleep(30000)"], { stdout: "ignore", stderr: "ignore" });
		try {
			// Real-time polling on kernel state (lsof visibility, vnode release) no test clock controls;
			// the image must be visible or the retention checks pass for the wrong reason.
			let liveImageVisible = false;
			for (let i = 0; i < 20 && !liveImageVisible; i++) {
				const seen = Bun.spawnSync(["/usr/sbin/lsof", "-t", "--", targetPath]);
				liveImageVisible = seen.exitCode === 0 && seen.stdout.toString().includes(String(live.pid));
				if (!liveImageVisible) await Bun.sleep(100);
			}
			expect(liveImageVisible).toBe(true);

			const { tempPath, backupPath, result } = await swap(targetPath, undefined, true, ".1700000000000.4242");
			expect((await result).ok).toBe(true);
			expect(await Bun.file(targetPath).text()).toBe("new binary");
			expect(await Bun.file(tempPath).exists()).toBe(false);
			expect(await Bun.file(backupPath).exists()).toBe(true);
			await updateCli.sweepStaleUpdateArtifacts(targetPath);
			expect(await Bun.file(backupPath).exists()).toBe(true);

			live.kill();
			await live.exited;
			for (let i = 0; i < 20 && (await Bun.file(backupPath).exists()); i++) {
				await updateCli.sweepStaleUpdateArtifacts(targetPath);
				await Bun.sleep(100);
			}
			expect(await Bun.file(backupPath).exists()).toBe(false);
		} finally {
			live.kill();
			await live.exited;
		}
	});
});

describe("update-cli binary-only release gating", () => {
	it.each([
		[{ storoslop: { dist: "binary" } }, "binary"],
		[{ storoslop: { dist: "npm" } }, "npm"],
		[{ storoslop: { dist: "cargo" } }, "binary"],
		[{ version: "1.2.3" }, undefined],
		[{ storoslop: {} }, undefined],
		[undefined, undefined],
	])("resolves dist of %j as %p", (manifest, expected) => {
		expect<string | undefined>(updateCli.resolveReleaseDist(manifest)).toBe(expected);
	});

	it.each<[{ version: string; dist?: "binary" | "npm" }, string, boolean]>([
		[{ version: "1.2.3", dist: "binary" }, "1.2.2", true],
		[{ version: "2.0.0", dist: "npm" }, "1.9.0", false],
		[{ version: "2.0.0" }, "1.9.0", true],
		[{ version: "2.0.0-rc.1" }, "1.9.0", true],
		[{ version: "1.10.0" }, "1.9.0", false],
		[{ version: "1.0.0" }, "2.0.0", false],
	])("forces binary for %j over %s: %p", (release, current, expected) => {
		expect(updateCli.shouldForceBinaryUpdate(release, current)).toBe(expected);
	});
});

describe("update-cli script-shim takeover", () => {
	const version = "18.0.0";
	const binaryName = "storoslop-windows-x64.exe";
	const url = `https://github.com/Zanooda/storoslop/releases/download/v${version}/${binaryName}`;

	function makeFetch(content: string, prerelease = false): (input: string | URL | Request) => Promise<Response> {
		const digest = `sha256:${Bun.SHA256.hash(content, "hex")}`;
		return async (input: string | URL | Request): Promise<Response> => {
			const requestUrl = String(input);
			if (requestUrl.startsWith("https://api.github.com/")) {
				return new Response(
					JSON.stringify({
						tag_name: `v${version}`,
						draft: false,
						prerelease,
						assets: [
							{
								name: binaryName,
								state: "uploaded",
								size: Buffer.byteLength(content),
								digest,
								browser_download_url: url,
							},
						],
					}),
				);
			}
			if (requestUrl === url) return new Response(content);
			throw new Error(`Unexpected request: ${requestUrl}`);
		};
	}

	const shims: Record<string, string> = {
		storoslop: "#!/bin/sh\nnode storoslop.js\n",
		"storoslop.cmd": "@node storoslop.js %*\n",
		"storoslop.ps1": "node storoslop.js @args\n",
	};

	/**
	 * Windows cannot launch the `#!/bin/sh` fake as `storoslop.exe`, so there the verifier reads the echoed
	 * version; POSIX runs it for real, by explicit path ($which cached the shim path before it moved).
	 */
	const verifyBinary =
		process.platform === "win32"
			? async (binaryPath: string, expectedVersion: string): Promise<updateCli.InstalledVersionVerification> => {
					const script = await Bun.file(binaryPath).text();
					const actual = updateCli.parseReportedVersion(script.match(/^echo (.+)$/m)?.[1] ?? "");
					return { ok: actual === expectedVersion, actual, path: binaryPath };
				}
			: undefined;

	/** Writes the npm shims (optionally with `storoslop.ps1` locked), then takes them over with a binary reporting `reports`. */
	async function takeOver(reports: string, lockPs1: boolean) {
		const dir = await makeTempDir();
		await writeShims(dir);
		// Real executable, no injected verifier: the takeover must verify the
		// exe by explicit path — $which cached the shim path before it was
		// renamed away, so a PATH re-resolution would fail here.
		const exe = `#!/bin/sh\necho storoslop/${version}\n`;

		await updateViaShimTakeover(path.join(dir, "storoslop.cmd"), version, {
			binaryName,
			fetchImpl: makeFetch(exe),
			githubToken: "test-token",
			verifyBinary,
		});

		expect(await Bun.file(path.join(dir, "storoslop.exe")).text()).toBe(exe);
		for (const name in shims) expect(await Bun.file(path.join(dir, name)).exists()).toBe(remaining.includes(name));
		expect(await residue(dir)).toEqual([]);
		for (const forwarder of remaining) {
			expect(await Bun.file(path.join(dir, forwarder)).text()).toContain('& "$PSScriptRoot\\storoslop.exe" @args');
		}
	});

	it.each([false, true])("restores the original shims on a wrong version (ps1 locked: %p)", async lockPs1 => {
		const { dir, result } = await takeOver("17.2.12", lockPs1);

		await expect(result).rejects.toThrow(
			/still reports 17\.2\.12 \(expected 18\.0\.0\); restored previous storoslop launcher/,
		);
		expect(await Bun.file(path.join(dir, "storoslop.exe")).exists()).toBe(false);
		for (const name in shims) expect(await Bun.file(path.join(dir, name)).text()).toBe(shims[name]);
		expect(await residue(dir)).toEqual([]);
	});

	it("installs a canary prerelease binary only when the caller opts in", async () => {
		const dir = await makeTempDir();
		await writeShims(dir);
		const exe = `#!/bin/sh\necho storoslop/${version}\n`;

		// A canary release is published as a prerelease: without opt-in the
		// takeover refuses the asset and leaves the shims intact.
		await expect(
			updateViaShimTakeover(path.join(dir, "storoslop.cmd"), version, {
				binaryName,
				fetchImpl: makeFetch(exe, true),
				githubToken: "test-token",
				verifyBinary,
			}),
		).rejects.toThrow("is a prerelease");
		expect(await Bun.file(path.join(dir, "storoslop.exe")).exists()).toBe(false);

		// allowPrerelease threads through to the asset resolver, so the canary
		// exe installs and the shims are retired.
		await updateViaShimTakeover(path.join(dir, "storoslop.cmd"), version, {
			binaryName,
			fetchImpl: makeFetch(exe, true),
			allowPrerelease: true,
			githubToken: "test-token",
			verifyBinary,
		});
		expect(await Bun.file(path.join(dir, "storoslop.exe")).text()).toBe(exe);
	});

	it.skipIf(process.platform === "win32")("reports the physical binary path verified after an update", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "storoslop");
		await Bun.write(targetPath, "old binary");
		const logSpy = spyOn(console, "log").mockImplementation(() => {});

		await updateViaBinaryAt(targetPath, version, {
			binaryName,
			fetchImpl: makeFetch(exe),
			githubToken: "test-token",
		});

		const messages = logSpy.mock.calls.map(([message]) => String(message));
		expect(messages.some(message => message.includes(targetPath) && message.includes(version))).toBe(true);
	});

	it("restores the shims and removes the exe when the exe reports the wrong version", async () => {
		const dir = await makeTempDir();
		await writeShims(dir);
		// Executable runs but reports the previous version -> full rollback.
		const exe = "#!/bin/sh\necho storoslop/17.2.12\n";

		await expect(
			updateViaShimTakeover(path.join(dir, "storoslop.cmd"), version, {
				binaryName,
				fetchImpl: makeFetch(exe),
				githubToken: "test-token",
				verifyBinary,
			}),
		).rejects.toThrow(/still reports 17\.2\.12 \(expected 18\.0\.0\); restored previous storoslop launcher/);

		expect(await Bun.file(path.join(dir, "storoslop.exe")).exists()).toBe(false);
		for (const name in shims) {
			expect(await Bun.file(path.join(dir, name)).text()).toBe(shims[name]);
		}
		const residue = (await fs.readdir(dir)).filter(name => name.endsWith(".bak") || name.endsWith(".new"));
		expect(residue).toEqual([]);
	});

	function renameLockingPs1(): Mock<typeof nodeFs.promises.rename> {
		const realRename = nodeFs.promises.rename;
		return spyOn(nodeFs.promises, "rename").mockImplementation(async (from, to) => {
			if (path.basename(String(from)) === "storoslop.ps1") {
				throw Object.assign(new Error("EPERM: file is locked"), { code: "EPERM" });
			}
			return await realRename(from, to);
		});
	}

	it("rewrites an immovable precedence-winning shim as a forwarder to the exe", async () => {
		const dir = await makeTempDir();
		await writeShims(dir);
		const exe = `#!/bin/sh\necho storoslop/${version}\n`;
		const renameSpy = renameLockingPs1();
		try {
			await updateViaShimTakeover(path.join(dir, "storoslop.cmd"), version, {
				binaryName,
				fetchImpl: makeFetch(exe),
				githubToken: "test-token",
				verifyBinary,
			});
		} finally {
			renameSpy.mockRestore();
		}

		expect(await Bun.file(path.join(dir, "storoslop.exe")).text()).toBe(exe);
		expect(await Bun.file(path.join(dir, "storoslop")).exists()).toBe(false);
		expect(await Bun.file(path.join(dir, "storoslop.cmd")).exists()).toBe(false);
		// PowerShell resolves .ps1 before .exe: the locked shim must now exec
		// the new binary instead of keeping its old body.
		expect(await Bun.file(path.join(dir, "storoslop.ps1")).text()).toContain(
			'& "$PSScriptRoot\\storoslop.exe" @args',
		);
	});

	it("restores a forwarded shim's original body when verification fails", async () => {
		const dir = await makeTempDir();
		await writeShims(dir);
		const exe = "#!/bin/sh\necho storoslop/17.2.12\n";
		const renameSpy = renameLockingPs1();
		try {
			await expect(
				updateViaShimTakeover(path.join(dir, "storoslop.cmd"), version, {
					binaryName,
					fetchImpl: makeFetch(exe),
					githubToken: "test-token",
					verifyBinary,
				}),
			).rejects.toThrow("restored previous storoslop launcher");
		} finally {
			process.env.PATH = originalPath;
		}
	});
});

describe("update-cli concurrent binary updates", () => {
	const version = "999.0.0";
	const binaryName = "storoslop-linux-x64";
	const url = `https://github.com/Zanooda/storoslop/releases/download/v${version}/${binaryName}`;
	const payload = Buffer.alloc(2048, 0x41);
	const digest = `sha256:${Bun.SHA256.hash(payload, "hex")}`;

	function metadata(): Response {
		return Response.json({
			tag_name: `v${version}`,
			draft: false,
			prerelease: false,
			assets: [{ name: binaryName, state: "uploaded", size: payload.byteLength, digest, browser_download_url: url }],
		});
	}

	const fastFetch = async (input: string | URL | Request): Promise<Response> => {
		const requestUrl = String(input);
		if (requestUrl.startsWith("https://api.github.com/")) return metadata();
		if (requestUrl === url) return new Response(payload);
		throw new Error(`Unexpected request: ${requestUrl}`);
	};

	const verify = async () => ({ ok: true, actual: version });
	const update = (targetPath: string, fetchImpl: Fetch, verifyInstalledVersion: typeof verify) =>
		updateCli.updateViaBinaryAt(targetPath, build, { fetchImpl, verifyInstalledVersion });

	async function prepare(): Promise<{ dir: string; targetPath: string }> {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "storoslop");
		await Bun.write(targetPath, "old binary");
		return { dir, targetPath };
	}

	// With a fixed `<binary>.new` temp, run B's pre-download unlink deleted slow run A's temp,
	// so A's chmod failed with ENOENT despite a valid digest.
	it("lets an overlapping slow run install after a fast run completes (#8434)", async () => {
		const { dir, targetPath } = await prepare();

		const aWroteFirstChunk = Promise.withResolvers<void>();
		const letAFinish = Promise.withResolvers<void>();
		const slowFetch = async (input: string | URL | Request): Promise<Response> => {
			const requestUrl = String(input);
			if (requestUrl.startsWith("https://api.github.com/")) return metadata();
			if (requestUrl === url) {
				return new Response(
					new ReadableStream<Uint8Array>({
						async start(controller) {
							controller.enqueue(payload.subarray(0, 1024));
							aWroteFirstChunk.resolve();
							await letAFinish.promise;
							controller.enqueue(payload.subarray(1024));
							controller.close();
						},
					}),
				);
			}
			throw new Error(`Unexpected request: ${requestUrl}`);
		};

		const runA = updateViaBinaryAt(targetPath, version, {
			binaryName,
			fetchImpl: slowFetch,
			verifyInstalledVersion: verify,
		});

		const runA = update(targetPath, serveDownload(build, slowBody), verify);
		await aWroteFirstChunk.promise;
		await updateViaBinaryAt(targetPath, version, {
			binaryName,
			fetchImpl: fastFetch,
			verifyInstalledVersion: verify,
		});
		letAFinish.resolve();
		await runA;

		expect(await Bun.file(targetPath).bytes()).toEqual(new Uint8Array(payload));
		expect(await residue(dir)).toEqual([]);
	});

	// The per-target lock serializes swap + sweep, so a concurrent run's sweep
	// cannot reclaim the live backup before a failed verification rolls it back.
	it("rolls back its backup when verification fails while another update runs", async () => {
		const { dir, targetPath } = await prepare();
		const [enteredVerify, releaseVerify] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const failingVerify = async () => {
			enteredVerify.resolve();
			await releaseVerify.promise;
			return { ok: false, actual: "0.0.0", path: targetPath };
		};

		const runA = updateViaBinaryAt(targetPath, version, {
			binaryName,
			fetchImpl: fastFetch,
			verifyInstalledVersion: failingVerify,
		});
		await enteredVerify.promise;
		const runB = updateViaBinaryAt(targetPath, version, {
			binaryName,
			fetchImpl: fastFetch,
			verifyInstalledVersion: verify,
		});
		releaseVerify.resolve();
		await expect(runA).rejects.toThrow(/still reports 0\.0\.0 \(expected 999\.0\.0\)/);
		await runB;

		expect(await Bun.file(targetPath).bytes()).toEqual(new Uint8Array(payload));
		const residue = (await fs.readdir(dir)).filter(name => name.endsWith(".bak") || name.endsWith(".new"));
		expect(residue).toEqual([]);
	});
});
describe("verifyInstalledVersion", () => {
	// A Windows shim takeover retires the launcher PATH first resolved (`storoslop.cmd`)
	// for one later on PATH (`storoslop.exe`); the check must follow it, not a cached path.
	it.skipIf(process.platform === "win32")("re-resolves PATH after an install moves the launcher", async () => {
		const [first, second] = [await makeTempDir(), await makeTempDir()];
		await Bun.write(path.join(first, "storoslop"), "#!/bin/sh\necho storoslop/1.0.0\n");
		await Bun.write(path.join(second, "storoslop"), "#!/bin/sh\necho storoslop/2.0.0\n");
		await fs.chmod(path.join(first, "storoslop"), 0o755);
		await fs.chmod(path.join(second, "storoslop"), 0o755);
		const originalPath = process.env.PATH;
		process.env.PATH = [first, second, originalPath].join(path.delimiter);
		try {
			expect((await verifyInstalledVersion("2.0.0")).actual).toBe("1.0.0");
			await fs.rm(path.join(first, "storoslop"));
			expect(await verifyInstalledVersion("2.0.0")).toEqual({
				ok: true,
				actual: "2.0.0",
				path: path.join(second, "storoslop"),
			});
		} finally {
			process.env.PATH = originalPath;
		}
	});
});

describe("managedInstallName", () => {
	async function managedRoot(): Promise<string> {
		const root = await makeTempDir();
		await fs.mkdir(path.join(root, "versions"));
		await fs.mkdir(path.join(root, "bin"));
		await Bun.write(path.join(root, "versions", "1.0.0"), "storoslop");
		await Bun.write(path.join(root, "manager.json"), JSON.stringify({ manager: "tern", name: "Tern" }));
		return root;
	}

	it.skipIf(process.platform === "win32")(
		"names the manager through the launcher symlink and a link outside the root",
		async () => {
			const root = await managedRoot();
			const launcher = path.join(root, "bin", "storoslop");
			await fs.symlink(path.join("..", "versions", "1.0.0"), launcher);
			const outside = path.join(await makeTempDir(), "storoslop");
			await fs.symlink(launcher, outside);

			expect(await managedInstallName(launcher)).toBe("Tern");
			expect(await managedInstallName(outside)).toBe("Tern");
		},
	);

	it("names the manager of a copied launcher (Windows layout)", async () => {
		const root = await managedRoot();
		const copy = path.join(root, "bin", "storoslop.exe");
		await Bun.write(copy, "storoslop");

		expect(await managedInstallName(copy)).toBe("Tern");
	});

	it("treats a binary without a readable manifest as unmanaged", async () => {
		const plain = path.join(await makeTempDir(), "bin", "storoslop");
		await Bun.write(plain, "storoslop");
		expect(await managedInstallName(plain)).toBeUndefined();

		const root = await managedRoot();
		await Bun.write(path.join(root, "manager.json"), "{not json");
		expect(await managedInstallName(path.join(root, "versions", "1.0.0"))).toBeUndefined();
	});
});
