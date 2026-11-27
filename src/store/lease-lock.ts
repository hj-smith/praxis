import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, statSync, renameSync, unlinkSync, linkSync } from "node:fs";

interface Owner { pid: number; timestamp: number; nonce: string }
export class LeaseBusy extends Error {}
/** Atomic rename claims a stale lease. Nonces fence delayed owners, including
 * PIDs reused by the OS; a releaser can never unlink its successor's lease. */
export function acquireLease(file: string, staleMs: number, now = Date.now) {
	const owner: Owner = { pid: process.pid, timestamp: now(), nonce: randomUUID() };
	const read = (name = file) => { const stat = statSync(name); const raw = readFileSync(name, "utf8"); let data: Partial<Owner> = {}; try { data = JSON.parse(raw); } catch { /* old empty lock: use mtime */ } return { data, raw, stat }; };
	const stale = (snapshot: ReturnType<typeof read>) => {
		if (Date.now() - snapshot.stat.mtimeMs >= staleMs || now() - (snapshot.data.timestamp ?? snapshot.stat.mtimeMs) >= staleMs) return true;
		if (Number.isInteger(snapshot.data.pid) && snapshot.data.pid! > 0) {
			try { process.kill(snapshot.data.pid!, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true; }
		}
		return false;
	};
	for (let attempt = 0; attempt < 4; attempt++) {
		try {
			writeFileSync(file, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
			// A competing stale takeover may have replaced us since creation.
			if (read().data.nonce !== owner.nonce) throw new LeaseBusy("Lease changed during acquisition");
			break;
		}
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
		let snapshot: ReturnType<typeof read>;
		try { snapshot = read(); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
		if (!stale(snapshot)) throw new LeaseBusy("Lease is held by another writer");
		const retired = `${file}.${randomUUID()}.stale`;
		try {
			renameSync(file, retired);
			const moved = read(retired);
			if (moved.raw !== snapshot.raw || moved.stat.ino !== snapshot.stat.ino) {
				// Another contender replaced the lease before our rename. Restore
				// without overwriting any newer owner and do not enter the section.
				try { linkSync(retired, file); } catch { /* successor already exists */ }
				throw new LeaseBusy("Lease changed during takeover");
			}
		} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
		finally { try { unlinkSync(retired); } catch { /* already reclaimed */ } }
	}
	const assertOwned = () => {
		let current: ReturnType<typeof read>; try { current = read(); } catch { throw new LeaseBusy("Lease was lost"); }
		if (current.data.nonce !== owner.nonce || stale(current)) throw new LeaseBusy("Lease was lost or expired");
	};
	assertOwned();
	return { assertOwned, release() { try { if (read().data.nonce === owner.nonce) unlinkSync(file); } catch { /* successor owns it, or already removed */ } } };
}
