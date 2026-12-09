/** The rows the kon's routes return (kons/kon-games/games.routes.ts), as far as the view reads them. */

export type GameStatus = "draft" | "published" | "archived";

export interface Game {
  id: string;
  title: string;
  slug: string;
  status: GameStatus;
  developer?: string | null;
  publisher?: string | null;
  releaseDate?: string | null;
  metacriticScore?: number | null;
  userRating?: number | null;
  isFeaturedOnHome?: boolean;
  coverArtId?: string | null;
}

/** `GET /api/games`: one page of games. */
export interface GamePage {
  docs: Game[];
  totalDocs: number;
  totalPages: number;
  page: number;
  limit: number;
}

/**
 * A curated collection. The field is `title`, not `name`: the column is `title` and the routes
 * read `body.title` (sending `name` made the create a 400, reading it left the name blank).
 * `games` are its PUBLISHED games, the ones `GET /collections` lists.
 */
export interface Collection {
  id: string;
  title: string;
  slug: string;
  displayOrder?: number | null;
  games?: unknown[];
}

export interface Platform {
  id: string;
  name: string;
  slug: string;
  manufacturer?: string | null;
  shortName?: string | null;
}

export interface Tag {
  id: string;
  name: string;
  slug: string;
  color?: string | null;
  category?: string | null;
}

/** `{ docs, totalDocs }`: the unpaginated lists (collections, platforms, tags). */
export interface List<T> {
  docs: T[];
  totalDocs?: number;
}
