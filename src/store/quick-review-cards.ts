import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";
import type { QuickReviewCard } from "../core/quick-review-card.ts";

export interface QuickReviewCardCache {
	version: 1;
	cards: QuickReviewCard[];
}

export class QuickReviewCardStore {
	readonly file: string;

	constructor(directory = PATHS.data) {
		this.file = path.join(directory, "review", "quick-cards.json");
	}

	read(): QuickReviewCard[] {
		try {
			const parsed = JSON.parse(fs.readFileSync(this.file, "utf8")) as QuickReviewCardCache | QuickReviewCard[];
			if (Array.isArray(parsed)) return parsed;
			if (parsed !== null && typeof parsed === "object" && Array.isArray(parsed.cards)) return parsed.cards;
			throw new Error(`Invalid quick-review card cache: ${this.file}`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	}

	write(cards: readonly QuickReviewCard[]): void {
		fs.mkdirSync(path.dirname(this.file), { recursive: true });
		const cache: QuickReviewCardCache = { version: 1, cards: [...cards] };
		writeFileAtomicSync(this.file, `${JSON.stringify(cache)}\n`);
	}

	upsert(cards: readonly QuickReviewCard[]): QuickReviewCard[] {
		const merged = new Map(this.read().map((card) => [card.itemId, card]));
		for (const card of cards) merged.set(card.itemId, card);
		const result = [...merged.values()];
		this.write(result);
		return result;
	}

	find(itemId: string): QuickReviewCard | undefined {
		return this.read().find((card) => card.itemId === itemId);
	}
}

export const quickReviewCardStore = new QuickReviewCardStore();
