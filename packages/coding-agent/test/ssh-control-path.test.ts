import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { controlPathFitsBudget, resolveSshControlDir, sshControlFallbackDir } from "../src/ssh/connection-manager";
import { assertOwnerPrivateDir, ownerPrivateDirError } from "../src/utils/owner-private-dir";

// Regression coverage for #9070: named-profile roots pushed the SSH ControlPath
// past macOS's 104-byte sun_path once OpenSSH appends its mux temp suffix.
describe("SSH control-path budget (#9070)", () => {
	it("rejects a control dir that overflows sun_path once %C.sock + mux temp bind is added", () => {
		// A representative macOS named-profile control dir is 54 bytes under the
		// fork's .storoslop root; the temporary bind path is 54 + 63 = 117 >= 104,
		// so it must not fit.
		const profileDir = "/Users/arthur/.storoslop/profiles/upstream/ssh-control";
		expect(Buffer.byteLength(profileDir)).toBe(54);
		expect(controlPathFitsBudget(profileDir, "darwin")).toBe(false);
		// The default (unprofiled) macOS dir stays within budget.
		expect(controlPathFitsBudget("/Users/arthur/.storoslop/ssh-control", "darwin")).toBe(true);
	});

	it("places the darwin boundary at 40 bytes of control dir", () => {
		expect(controlPathFitsBudget("a".repeat(40), "darwin")).toBe(true);
		expect(controlPathFitsBudget("a".repeat(41), "darwin")).toBe(false);
	});

	it("routes on platform: 42-byte dir fits Linux's 108 but not macOS's 104", () => {
		const dir = "a".repeat(42);
		expect(controlPathFitsBudget(dir, "darwin")).toBe(false);
		expect(controlPathFitsBudget(dir, "linux")).toBe(true);
		// Linux boundary sits at 44 bytes.
		expect(controlPathFitsBudget("a".repeat(44), "linux")).toBe(true);
		expect(controlPathFitsBudget("a".repeat(45), "linux")).toBe(false);
	});
});

describe("sshControlFallbackDir", () => {
	it("is deterministic and leaves 11 bytes of macOS sun_path slack", () => {
		const canonicalDir = "/Users/arthur/.storoslop/profiles/upstream/ssh-control";
		const a = sshControlFallbackDir(canonicalDir, 501);
		const b = sshControlFallbackDir(canonicalDir, 501);
		expect(a).toBe(b);
		expect(a).toBe("/tmp/storoslop-8b1dd6c21fd7e0105efe");
		expect(Buffer.byteLength(a)).toBe(29);
		const tempBind = path.join(a, `${"a".repeat(40)}.sock.${"b".repeat(16)}`);
		expect(Buffer.byteLength(tempBind)).toBe(92);
		expect(103 - Buffer.byteLength(tempBind)).toBe(11);
		expect(controlPathFitsBudget(a, "darwin")).toBe(true);
	});

	it("isolates distinct canonical control directories and uids", () => {
		const base = "/Users/arthur/.storoslop/ssh-control";
		expect(sshControlFallbackDir(base, 501)).not.toBe(
			sshControlFallbackDir("/different/xdg/state/storoslop/ssh-control", 501),
		);
		expect(sshControlFallbackDir(base, 501)).not.toBe(sshControlFallbackDir(base, 502));
	});
});

describe("resolveSshControlDir", () => {
	it("keeps the canonical dir when it fits", () => {
		const canonicalDir = "/Users/arthur/.storoslop/ssh-control";
		expect(resolveSshControlDir({ canonicalDir, platform: "darwin", uid: 501 })).toEqual({
			dir: canonicalDir,
			shared: false,
		});
	});

	it("relocates to the bounded shared fallback when the canonical dir overflows", () => {
		const canonicalDir = "/Users/arthur/.storoslop/profiles/upstream/ssh-control";
		const choice = resolveSshControlDir({ canonicalDir, platform: "darwin", uid: 501, tmpBase: "/tmp" });
		expect(choice).toEqual({ dir: "/tmp/storoslop-8b1dd6c21fd7e0105efe", shared: true });
		expect(controlPathFitsBudget(choice.dir, "darwin")).toBe(true);
	});

	it("never relocates on Windows (ControlMaster unused) even for a long path", () => {
		const canonicalDir = "/Users/arthur/.storoslop/profiles/upstream/ssh-control";
		expect(resolveSshControlDir({ canonicalDir, platform: "win32", uid: 501 })).toEqual({
			dir: canonicalDir,
			shared: false,
		});
	});

	it("keeps the canonical dir when there is no uid to key the fallback", () => {
		const canonicalDir = "/Users/arthur/.storoslop/profiles/upstream/ssh-control";
		expect(resolveSshControlDir({ canonicalDir, platform: "darwin", uid: undefined })).toEqual({
			dir: canonicalDir,
			shared: false,
		});
	});
});

describe("ownerPrivateDirError", () => {
	const ok = { isSymlink: false, isDir: true, uid: 501, mode: 0o700 };

	it("accepts an owner-private directory", () => {
		expect(ownerPrivateDirError(ok, 501)).toBeNull();
	});

	it("rejects a symlink, non-directory, foreign owner, and loose mode", () => {
		expect(ownerPrivateDirError({ ...ok, isSymlink: true }, 501)).toBe("is a symlink");
		expect(ownerPrivateDirError({ ...ok, isDir: false }, 501)).toBe("is not a directory");
		expect(ownerPrivateDirError({ ...ok, uid: 999 }, 501)).toContain("not 501");
		expect(ownerPrivateDirError({ ...ok, mode: 0o755 }, 501)).toContain("0700");
	});

	it("skips the owner check when the process has no uid", () => {
		expect(ownerPrivateDirError({ ...ok, uid: 999 }, undefined)).toBeNull();
	});
});

describe("assertOwnerPrivateDir", () => {
	const posixIt = it.skipIf(process.platform === "win32");

	posixIt("normalizes loose permissions on the real directory in place", () => {
		using root = TempDir.createSync("storoslop-ssh-guard-");
		const dir = root.join("ctl");
		fs.mkdirSync(dir);
		fs.chmodSync(dir, 0o755);
		assertOwnerPrivateDir(dir, "SSH control directory");
		expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
	});

	posixIt("refuses a symlinked final component even when its target is valid", () => {
		using root = TempDir.createSync("storoslop-ssh-guard-");
		const victim = root.join("victim");
		const link = root.join("ctl");
		fs.mkdirSync(victim, { mode: 0o700 });
		fs.symlinkSync(victim, link);
		expect(() => assertOwnerPrivateDir(link, "SSH control directory")).toThrow("is a symlink");
	});

	it("refuses a non-directory", () => {
		using root = TempDir.createSync("storoslop-ssh-guard-");
		const file = root.join("ctl");
		fs.writeFileSync(file, "");
		expect(() => assertOwnerPrivateDir(file, "SSH control directory")).toThrow("is not a directory");
	});
});
