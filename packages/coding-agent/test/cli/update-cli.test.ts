import { afterEach, describe, expect, it, vi } from "bun:test";
import { $ } from "bun";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { getLatestRelease, runUpdateCommand } from "../../src/cli/update-cli";

type FetchInput = string | URL | Request;
type FetchInit = RequestInit | BunFetchRequestInit;

const FORK_RELEASE_URL = "https://api.github.com/repos/Zanooda/storoslop/releases/latest";
const FORK_RELEASE = { tag_name: "v999.0.0" };

describe("runUpdateCommand fetch cancellation", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("checks the fork release metadata with a timeout signal", async () => {
		let requestSignal: AbortSignal | undefined;
		const requestedUrls: string[] = [];
		vi.spyOn(console, "log").mockImplementation(() => {});
		const fetchStub = Object.assign(
			async (input: FetchInput, init?: FetchInit) => {
				requestSignal = init?.signal ?? undefined;
				requestedUrls.push(String(input));
				return Response.json(FORK_RELEASE);
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchStub);

		await runUpdateCommand({ force: false, check: true });

		expect(requestSignal).toBeInstanceOf(AbortSignal);
		// The fork's own update flow must talk to the storoslop release endpoint.
		expect(requestedUrls).toContain(FORK_RELEASE_URL);
	});
});

describe("runUpdateCommand mise update", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		await Promise.all(tempDirs.splice(0).map(dir => removeWithRetries(dir)));
	});

	// `active` is the tool `mise which omp --plugin` reports. A direct install on PATH
	// can belong to another tool than the active one; a shim always runs the active one.
	it.skipIf(process.platform === "win32").each([
		["installs/oh-my-pi/latest", "oh-my-pi", "github:can1357/oh-my-pi"],
		["installs/github-Zanooda-storoslop/latest", "github:Zanooda/storoslop", "oh-my-pi"],
		[
			"installs/npm-oh-my-pi-pi-coding-agent/latest",
			"npm:@oh-my-pi/pi-coding-agent",
			"npm:@oh-my-pi/pi-coding-agent",
		],
		["shims", "oh-my-pi", "oh-my-pi"],
		["shims", "github:can1357/oh-my-pi", "github:can1357/oh-my-pi"],
		["shims", "npm:@oh-my-pi/pi-coding-agent", "npm:@oh-my-pi/pi-coding-agent"],
	])("updates %s/storoslop through mise using %s (active: %s)", async (dir, tool, active) => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "storoslop-update-mise-")));
		tempDirs.push(root);
		const bin = path.join(root, dir);
		const omp = path.join(bin, "storoslop");
		const mise = path.join(root, "mise");
		await fs.mkdir(bin, { recursive: true });
		await Bun.write(omp, "#!/bin/sh\necho storoslop/1.0.0\n");
		await fs.chmod(omp, 0o755);
		await Bun.write(
			mise,
			`#!/bin/sh
case "$*" in
	"bin-paths oh-my-pi") echo "${root}/installs/oh-my-pi/latest" ;;
	"bin-paths github:can1357/oh-my-pi") echo "${root}/installs/github-can1357-oh-my-pi/latest" ;;
	"bin-paths github:Zanooda/storoslop") echo "${root}/installs/github-Zanooda-storoslop/latest" ;;
	"bin-paths npm:@oh-my-pi/pi-coding-agent") echo "${root}/installs/npm-oh-my-pi-pi-coding-agent/latest" ;;
	"which storoslop --plugin") echo "${active}" ;;
	"upgrade --help") echo --before ;;
	"upgrade ${tool} --bump --before 0s") ;;
	"install --force ${tool}@999.0.0") printf '#!/bin/sh\\necho storoslop/999.0.0\\n' > "${omp}" ;;
	*) exit 1 ;;
esac
`,
		);
		await fs.chmod(mise, 0o755);
		const scriptPath = path.join(root, "run-update.ts");
		const updateCliPath = path.resolve(import.meta.dir, "../../src/cli/update-cli.ts");
		await Bun.write(
			scriptPath,
			`const { runUpdateCommand } = await import(${JSON.stringify(updateCliPath)});
globalThis.fetch = (async () => Response.json({ tag_name: "v999.0.0" })) as typeof fetch;
const outcome = await runUpdateCommand({ force: true, check: false });
process.stdout.write(\`RESULT:\${JSON.stringify(outcome)}\\n\`);
`,
		);
		const env: Record<string, string | undefined> = {
			...process.env,
			MISE_DATA_DIR: root,
			PATH: `${bin}${path.delimiter}${root}${path.delimiter}/usr/bin${path.delimiter}/bin`,
		};
		delete env.MISE_INSTALLS_DIR;
		const child = Bun.spawn([process.execPath, scriptPath], {
			cwd: root,
			env,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (exitCode !== 0) throw new Error(`update command failed: ${stdout}${stderr}`);
		const resultLine = stdout.split("\n").find(line => line.startsWith("RESULT:"));
		if (!resultLine) throw new Error(`update command printed no result: ${stdout}${stderr}`);

		expect(JSON.parse(resultLine.slice("RESULT:".length))).toEqual({ kind: "installed", version: "999.0.0" });
		expect((await $`${omp} --version`.quiet()).text().trim()).toBe("storoslop/999.0.0");
	});
});

describe("getLatestRelease fork update contract", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("resolves version, tag, and binary dist from the fork release tag_name", async () => {
		const requestedUrls: string[] = [];
		const fetchStub = Object.assign(
			async (input: FetchInput) => {
				requestedUrls.push(String(input));
				return Response.json({ tag_name: "v999.0.0" });
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchStub);

		const release = await getLatestRelease();

		expect(requestedUrls).toEqual([FORK_RELEASE_URL]);
		expect(release.tag).toBe("v999.0.0");
		expect(release.version).toBe("999.0.0");
		expect(release.dist).toBe("binary");
		expect(release.packages).toEqual({ pkg: "@oh-my-pi/pi-coding-agent", natives: "@oh-my-pi/pi-natives" });
	});

	it("normalizes a version without a leading v prefix", async () => {
		const fetchStub = Object.assign(async () => Response.json({ tag_name: "999.1.0" }), {
			preconnect: globalThis.fetch.preconnect,
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchStub);

		const release = await getLatestRelease();

		expect(release.tag).toBe("v999.1.0");
		expect(release.version).toBe("999.1.0");
	});
});
