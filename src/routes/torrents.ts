import type { Web } from "@rabbit-company/web";
import type { Database, Category } from "../database/index.ts";
import type { Storage } from "../storage/types.ts";
import { Logger } from "../logger.ts";

interface Services {
	db: Database;
	storage: Storage;
}

const CATEGORIES = new Set<Category>(["anime", "movies", "series"]);

export function registerTorrentRoutes(app: Web, services: Services): void {
	const { db, storage } = services;

	app.get("/api/torrent/:category/:id", async (ctx) => {
		const category = ctx.params.category as Category;
		if (!CATEGORIES.has(category)) {
			return ctx.json({ error: "Invalid category" }, 400);
		}
		const id = parseInt(ctx.params.id!, 10);
		if (!Number.isFinite(id)) {
			return ctx.json({ error: "Invalid id" }, 400);
		}

		const release = await db.findById(category, id);
		if (!release) {
			return ctx.json({ error: "Not found" }, 404);
		}

		let bytes: Uint8Array;
		try {
			bytes = await storage.read(release.torrent_file);
		} catch (err: any) {
			Logger.error("Storage read failed:", err);
			return ctx.json({ error: "Torrent file not available" }, 500);
		}

		const safeName = release.torrent_name.replace(/[\r\n"]/g, "");
		// Header values must be ASCII: build a plain fallback for `filename`
		// and put the real UTF-8 name in `filename*` (RFC 6266 / RFC 5987).
		const asciiName = safeName
			.replace(/[‘’‚′]/g, "'")
			.replace(/[“”„″]/g, "")
			.replace(/[‐-―−]/g, "-")
			.replace(/…/g, "...")
			.normalize("NFKD")
			.replace(/[̀-ͯ]/g, "")
			.replace(/[^\x20-\x7E]/g, "_")
			.replace(/\\/g, "_");
		const encoded = encodeURIComponent(`${safeName}.torrent`).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

		return new Response(Buffer.from(bytes), {
			status: 200,
			headers: {
				"Access-Control-Allow-Origin": "*",
				"Content-Type": "application/x-bittorrent",
				"Content-Disposition": `attachment; filename="${asciiName}.torrent"; filename*=UTF-8''${encoded}`,
				"Content-Length": String(bytes.byteLength),
				"Cache-Control": "public, max-age=60",
			},
		});
	});
}
