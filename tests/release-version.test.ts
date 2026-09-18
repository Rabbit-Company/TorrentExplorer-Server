import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Web } from "@rabbit-company/web";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config.ts";
import { Database, type Category } from "../src/database/index.ts";
import { parseTorrentFilename } from "../src/parser/filename.ts";
import { registerCategoryRoutes } from "../src/routes/categories.ts";
import { registerTorrentRoutes } from "../src/routes/torrents.ts";
import { registerTorznabRoutes } from "../src/routes/torznab.ts";
import { mediaPrefix } from "../src/routes/media.ts";
import { LocalStorage } from "../src/storage/local.ts";

const title = "Test Series";
const tags = "[Bluray-1080p][Opus 2.0][Dual Audio][AV1]";
const config = {
	server: { token: "release-version-test-token" },
	database: { url: "sqlite://:memory:" },
	frontend: { url: "https://torrents.example.com" },
	brand: { releaseGroup: "RabbitCompany" },
} as Config;

type Bencoded = string | number | Bencoded[] | { [key: string]: Bencoded };

function bencode(value: Bencoded): Buffer {
	if (typeof value === "number") return Buffer.from(`i${value}e`);
	if (typeof value === "string") return Buffer.from(`${Buffer.byteLength(value)}:${value}`);
	if (Array.isArray(value)) return Buffer.concat([Buffer.from("l"), ...value.map(bencode), Buffer.from("e")]);
	return Buffer.concat([
		Buffer.from("d"),
		...Object.keys(value)
			.sort()
			.flatMap((key) => [bencode(key), bencode(value[key]!)]),
		Buffer.from("e"),
	]);
}

describe("versioned release names", () => {
	test.each(["S01 v1", "S01 v2", "S01v2", "S01 v12"])("keeps the release identity for %s", (marker) => {
		const parsed = parseTorrentFilename(`[RabbitCompany] ${title} (2024) - ${marker} ${tags}.torrent`);
		expect(parsed).toMatchObject({
			releaseGroup: "RabbitCompany",
			title,
			year: 2024,
			season: "S01",
			version: Number(marker.match(/v(\d+)/)![1]),
			tags: ["Bluray-1080p", "Opus 2.0", "Dual Audio", "AV1"],
		});
	});

	test("preserves names without a release version", () => {
		expect(parseTorrentFilename(`[RabbitCompany] ${title} (2024) - S01 ${tags}`)).toMatchObject({
			title,
			year: 2024,
			season: "S01",
			version: null,
		});
		expect(parseTorrentFilename("[RabbitCompany] V2 Adventure (2024) - S01 [AV1]").title).toBe("V2 Adventure");
	});

	test("excludes movie versions from the title", () => {
		expect(parseTorrentFilename("[RabbitCompany] Some Movie (2024) v2 [AV1].torrent")).toMatchObject({
			title: "Some Movie",
			year: 2024,
			season: null,
			version: 2,
		});
	});
});

describe("versioned uploads", () => {
	let app: Web;
	let db: Database;
	let storage: LocalStorage;
	let storagePath: string;

	beforeEach(async () => {
		db = await Database.init(config);
		storagePath = await mkdtemp(join(tmpdir(), "torrent-release-test-"));
		storage = new LocalStorage(storagePath);
		app = new Web();
		registerCategoryRoutes(app, { db, storage, config });
		registerTorrentRoutes(app, { db, storage });
		registerTorznabRoutes(app, { db, config });
	});

	afterEach(async () => {
		await db?.sql.close();
		if (storagePath) await rm(storagePath, { recursive: true, force: true });
	});

	async function upload(version: number | null, category: Category = "anime", season = "S01", content = "first") {
		const versionSuffix = version === null ? "" : ` v${version}`;
		const name = `[RabbitCompany] ${title} (2024) - ${season}${versionSuffix} ${tags}`;
		const episode = `${title} (2024) - ${season}E01${version === null ? "" : `v${version}`} - Episode One ${tags}-RabbitCompany`;
		const bytes = bencode({
			announce: "udp://tracker.example.com:6969/announce",
			info: {
				name,
				files: [{ length: content.length, path: [`${episode}.mkv`] }],
				"piece length": 16384,
				pieces: content.padEnd(20, "x"),
			},
		});
		const form = new FormData();
		form.append("torrent", new File([new Uint8Array(bytes)], `${name}.torrent`));
		form.append("mediainfo", new File([`Complete name : /private/${episode}.mkv`], `${episode}.txt`));
		form.append("screenshots", new File(["image"], `${episode}_1.webp`));
		const response = await app.handle(
			new Request(`http://backend.example.com/api/${category}`, {
				method: "POST",
				headers: { Authorization: `Bearer ${config.server.token}` },
				body: form,
			}),
		);
		const body = await response.json();
		expect([200, 201]).toContain(response.status);
		return { response, body, bytes, name, episode };
	}

	async function feed() {
		const response = await app.handle(new Request("http://backend.example.com/api/rss"));
		expect(response.status).toBe(200);
		const xml = await response.text();
		return {
			xml,
			guid: xml.match(/<guid>(.*?)<\/guid>/)![1]!,
			download: xml.match(/<enclosure url="([^"]+)"[^>]*type="application\/x-bittorrent"/)![1]!,
		};
	}

	test("v2 replaces the existing season and removes its old torrent, media, comments, and scrape stats", async () => {
		const original = await upload(null);
		expect(original.response.status).toBe(201);
		const oldRelease = (await db.findById("anime", original.body.id))!;
		const oldMedia = await storage.list(mediaPrefix(oldRelease.torrent_file));
		expect(oldMedia).toHaveLength(2);
		await db.insertComment({ release_id: oldRelease.id, parent_id: null, author_type: "anonymous", body: "Old issue", created_at: 1 });
		await db.sql`UPDATE releases SET uploaded_at = 1, seeders = 10, leechers = 2, completed = 3, last_scraped_at = 1 WHERE id = ${oldRelease.id}`;
		const replacement = await upload(2);
		expect(replacement.response.status).toBe(200);
		expect(replacement.body).toMatchObject({ id: original.body.id, replaced: true, title, year: 2024, season: "S01", torrent_name: replacement.name });
		const release = (await db.findById("anime", original.body.id))!;
		expect(release.info_hash).not.toBe(oldRelease.info_hash);
		expect(release.uploaded_at).toBeGreaterThan(1);
		expect(release).toMatchObject({ seeders: null, leechers: null, completed: null, last_scraped_at: null });
		expect(release.mediainfo).toContain(`${replacement.episode}.mkv`);
		expect(release.mediainfo).not.toContain("/private/");
		expect(JSON.parse(release.files!)[0].path).toEqual([`${replacement.episode}.mkv`]);
		expect(await db.listCommentsForRelease(release.id)).toHaveLength(0);
		expect(await storage.exists(oldRelease.torrent_file)).toBe(false);
		for (const key of oldMedia) expect(await storage.exists(key)).toBe(false);
		expect(await storage.list(mediaPrefix(release.torrent_file))).toHaveLength(2);
		const rows = await db.sql`SELECT COUNT(*) AS count FROM releases`;
		expect(Number(rows[0].count)).toBe(1);
	});

	test("explicit v1 and subsequent versions keep the same release ID", async () => {
		const original = await upload(1);
		const v2 = await upload(2);
		const v3 = await upload(3);
		expect(v2.body.id).toBe(original.body.id);
		expect(v3.body.id).toBe(original.body.id);
		expect(v3.body.replaced).toBe(true);
	});

	test("other seasons and categories remain separate releases", async () => {
		const original = await upload(null);
		const nextSeason = await upload(2, "anime", "S02");
		const otherCategory = await upload(2, "series");
		expect(nextSeason.response.status).toBe(201);
		expect(otherCategory.response.status).toBe(201);
		expect(nextSeason.body.id).not.toBe(original.body.id);
		expect(otherCategory.body.id).not.toBe(original.body.id);
	});

	test("RSS exposes a new revision while detail links and release ID stay stable", async () => {
		const original = await upload(null);
		const firstFeed = await feed();
		const detailUrl = `https://torrents.example.com/anime/${original.body.id}`;
		expect(firstFeed.guid).toBe(detailUrl);
		const replacement = await upload(2);
		const release = (await db.findById("anime", original.body.id))!;
		const updatedFeed = await feed();
		expect(updatedFeed.guid).toBe(`${detailUrl}#${release.info_hash}`);
		expect(updatedFeed.guid).not.toBe(firstFeed.guid);
		expect(updatedFeed.xml).toContain(`<link>${detailUrl}</link>`);
		expect(updatedFeed.xml).toContain(`<title>${replacement.name}</title>`);
		expect(updatedFeed.xml).toContain('name="season" value="1"');
		expect(updatedFeed.download).not.toBe(firstFeed.download);
		expect(updatedFeed.download).toContain(`?v=${release.info_hash}`);
		for (const url of [updatedFeed.download, firstFeed.download]) {
			const response = await app.handle(new Request(url));
			expect(response.status).toBe(200);
			expect(response.headers.get("Cache-Control")).toBe("public, max-age=60");
			expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(replacement.bytes));
		}
		await upload(2);
		expect((await feed()).guid).toBe(updatedFeed.guid);
		await upload(2, "anime", "S01", "changed");
		expect((await feed()).guid).not.toBe(updatedFeed.guid);
	});

	test("RSS still distinguishes revisions when torrent metadata is unavailable", async () => {
		const original = await upload(2);
		await db.sql`UPDATE releases SET info_hash = NULL, uploaded_at = 1 WHERE id = ${original.body.id}`;
		const firstFeed = await feed();
		expect(firstFeed.guid).toEndWith("#v2-1");
		await db.sql`UPDATE releases SET uploaded_at = 2 WHERE id = ${original.body.id}`;
		expect((await feed()).guid).toEndWith("#v2-2");
	});
});
