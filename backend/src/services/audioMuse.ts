import axios from "axios";
import pLimit from "p-limit";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";

interface AudioMuseSearchResult {
    item_id: string;
    title: string;
    author: string;
}

interface AudioMuseScore {
    author?: string;
    energy?: number;
    item_id?: string;
    key?: string;
    mood_vector?: string;
    other_features?: string;
    scale?: string;
    tempo?: number;
    title?: string;
}

export interface AudioMuseTrackCandidate {
    id: string;
    title: string;
    displayTitle?: string | null;
    artistName: string;
    audioMuseItemId?: string | null;
}

interface ParsedAudioMuseFeatures {
    bpm: number | null;
    key: string | null;
    keyScale: string | null;
    energy: number | null;
    danceability: number | null;
    valence: number | null;
    arousal: number | null;
    moodHappy: number | null;
    moodSad: number | null;
    moodRelaxed: number | null;
    moodAggressive: number | null;
    moodParty: number | null;
    moodTags: string[];
    essentiaGenres: string[];
}

const DEFAULT_AUDIO_MUSE_URL = "http://localhost:8001";
function clamp(value: number, min = 0, max = 1) {
    return Math.max(min, Math.min(max, value));
}

function normalizeText(value: string): string {
    return value
        .toLowerCase()
        .replace(/\([^)]*\)/g, " ")
        .replace(/\[[^\]]*\]/g, " ")
        .replace(/[^a-z0-9\s]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function tokenize(value: string): Set<string> {
    if (!value) return new Set();
    return new Set(
        value
            .split(" ")
            .map((token) => token.trim())
            .filter((token) => token.length > 1)
    );
}

function tokenOverlapScore(a: string, b: string): number {
    const tokensA = tokenize(a);
    const tokensB = tokenize(b);
    if (tokensA.size === 0 || tokensB.size === 0) return 0;
    let overlap = 0;
    for (const token of tokensA) {
        if (tokensB.has(token)) overlap += 1;
    }
    return overlap / Math.max(tokensA.size, tokensB.size);
}

function parseFeatureString(value?: string): Record<string, number> {
    if (!value) return {};
    return value.split(",").reduce<Record<string, number>>((acc, entry) => {
        const [rawKey, rawValue] = entry.split(":");
        const key = (rawKey || "").trim().toLowerCase();
        const parsed = Number.parseFloat((rawValue || "").trim());
        if (!Number.isNaN(parsed) && key) {
            acc[key] = parsed;
        }
        return acc;
    }, {});
}

function generateMoodTags(features: {
    bpm?: number | null;
    energy?: number | null;
    valence?: number | null;
    arousal?: number | null;
    danceability?: number | null;
    keyScale?: string | null;
    moodHappy?: number | null;
    moodSad?: number | null;
    moodRelaxed?: number | null;
    moodAggressive?: number | null;
}) {
    const tags: string[] = [];
    const bpm = features.bpm ?? 0;
    const energy = features.energy ?? 0.5;
    const valence = features.valence ?? 0.5;
    const arousal = features.arousal ?? 0.5;
    const danceability = features.danceability ?? 0.5;
    const keyScale = (features.keyScale || "").toLowerCase();

    const moodHappy = features.moodHappy;
    const moodSad = features.moodSad;
    const moodRelaxed = features.moodRelaxed;
    const moodAggressive = features.moodAggressive;

    if (moodHappy !== null && moodHappy !== undefined && moodHappy >= 0.6) {
        tags.push("happy", "uplifting");
    }
    if (moodSad !== null && moodSad !== undefined && moodSad >= 0.6) {
        tags.push("sad", "melancholic");
    }
    if (moodRelaxed !== null && moodRelaxed !== undefined && moodRelaxed >= 0.6) {
        tags.push("relaxed", "chill");
    }
    if (moodAggressive !== null && moodAggressive !== undefined && moodAggressive >= 0.6) {
        tags.push("aggressive", "intense");
    }

    if (arousal >= 0.7) {
        tags.push("energetic", "upbeat");
    } else if (arousal <= 0.3) {
        tags.push("calm", "peaceful");
    }

    if (!tags.includes("happy") && !tags.includes("sad")) {
        if (valence >= 0.7) {
            tags.push("happy", "uplifting");
        } else if (valence <= 0.3) {
            tags.push("sad", "melancholic");
        }
    }

    if (danceability >= 0.7) {
        tags.push("dance", "groovy");
    }

    if (bpm >= 140) {
        tags.push("fast");
    } else if (bpm > 0 && bpm <= 80) {
        tags.push("slow");
    }

    if (keyScale === "minor" && !tags.includes("happy")) {
        tags.push("moody");
    }

    if (arousal >= 0.7 && bpm >= 120) {
        tags.push("workout");
    }
    if (arousal <= 0.4 && valence <= 0.4) {
        tags.push("atmospheric");
    }
    if (arousal <= 0.3 && bpm > 0 && bpm <= 90) {
        tags.push("chill");
    }
    if (moodAggressive !== null && moodAggressive !== undefined && moodAggressive >= 0.5 && bpm >= 120) {
        tags.push("intense");
    }

    return Array.from(new Set(tags)).slice(0, 12);
}

function parseAudioMuseScore(score: AudioMuseScore): ParsedAudioMuseFeatures {
    const other = parseFeatureString(score.other_features);
    const moods = parseFeatureString(score.mood_vector);

    const tempo = typeof score.tempo === "number" ? score.tempo : null;
    const energy = typeof score.energy === "number" ? score.energy : null;
    const danceability =
        typeof other.danceable === "number"
            ? other.danceable
            : typeof other.danceability === "number"
            ? other.danceability
            : null;

    const moodHappy = typeof other.happy === "number" ? other.happy : null;
    const moodSad = typeof other.sad === "number" ? other.sad : null;
    const moodRelaxed =
        typeof other.relaxed === "number" ? other.relaxed : null;
    const moodAggressive =
        typeof other.aggressive === "number" ? other.aggressive : null;
    const moodParty = typeof other.party === "number" ? other.party : null;

    const valence =
        moodHappy !== null || moodSad !== null
            ? clamp(((moodHappy ?? 0.5) + (1 - (moodSad ?? 0.5))) / 2)
            : null;

    const tempoNorm =
        tempo !== null ? clamp((tempo - 60) / 120) : 0.5;
    const energyBase = energy ?? 0.5;
    const arousal = clamp(
        energyBase * 0.35 +
            (moodAggressive ?? 0.5) * 0.35 +
            (moodParty ?? 0.5) * 0.2 +
            tempoNorm * 0.1
    );

    const moodTags = generateMoodTags({
        bpm: tempo,
        energy,
        valence,
        arousal,
        danceability,
        keyScale: score.scale ?? null,
        moodHappy,
        moodSad,
        moodRelaxed,
        moodAggressive,
    });

    const essentiaGenres = Object.entries(moods)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([label]) => label.toLowerCase());

    return {
        bpm: tempo ? Math.round(tempo * 10) / 10 : null,
        key: score.key ?? null,
        keyScale: score.scale ? score.scale.toLowerCase() : null,
        energy,
        danceability,
        valence,
        arousal,
        moodHappy,
        moodSad,
        moodRelaxed,
        moodAggressive,
        moodParty,
        moodTags,
        essentiaGenres,
    };
}

function scoreSearchResult(
    queryTitle: string,
    queryArtist: string,
    result: AudioMuseSearchResult
): number {
    const normalizedQueryTitle = normalizeText(queryTitle);
    const normalizedResultTitle = normalizeText(result.title);
    const normalizedQueryArtist = normalizeText(queryArtist);
    const normalizedResultArtist = normalizeText(result.author || "");

    let score = 0;
    if (normalizedQueryTitle === normalizedResultTitle) {
        score += 4;
    } else if (
        normalizedResultTitle.includes(normalizedQueryTitle) ||
        normalizedQueryTitle.includes(normalizedResultTitle)
    ) {
        score += 3;
    } else {
        score += tokenOverlapScore(
            normalizedQueryTitle,
            normalizedResultTitle
        ) * 2;
    }

    if (normalizedQueryArtist && normalizedResultArtist) {
        if (normalizedQueryArtist === normalizedResultArtist) {
            score += 3;
        } else if (
            normalizedResultArtist.includes(normalizedQueryArtist) ||
            normalizedQueryArtist.includes(normalizedResultArtist)
        ) {
            score += 2;
        } else {
            score += tokenOverlapScore(
                normalizedQueryArtist,
                normalizedResultArtist
            );
        }
    }

    return score;
}

async function searchAudioMuseTrack(
    baseUrl: string,
    title: string,
    artist: string
): Promise<AudioMuseSearchResult | null> {
    const client = axios.create({ baseURL: baseUrl, timeout: 10000 });

    try {
        const response = await client.get<AudioMuseSearchResult[]>(
            "/api/search_tracks",
            {
                params: {
                    title,
                    artist,
                },
            }
        );
        const results = response.data || [];
        if (results.length === 0) return null;

        const ranked = results
            .map((result) => ({
                result,
                score: scoreSearchResult(title, artist, result),
            }))
            .sort((a, b) => b.score - a.score);

        return ranked[0]?.result ?? null;
    } catch (error) {
        logger.warn("[AudioMuse] Search failed with artist filter:", error);
    }

    try {
        const response = await client.get<AudioMuseSearchResult[]>(
            "/api/search_tracks",
            {
                params: {
                    title,
                },
            }
        );
        const results = response.data || [];
        if (results.length === 0) return null;

        const ranked = results
            .map((result) => ({
                result,
                score: scoreSearchResult(title, "", result),
            }))
            .sort((a, b) => b.score - a.score);

        return ranked[0]?.result ?? null;
    } catch (error) {
        logger.warn("[AudioMuse] Search failed without artist filter:", error);
        return null;
    }
}

async function getAudioMuseScore(
    baseUrl: string,
    itemId: string
): Promise<AudioMuseScore | null> {
    const client = axios.create({ baseURL: baseUrl, timeout: 15000 });
    try {
        const response = await client.get<AudioMuseScore>(
            "/external/get_score",
            { params: { id: itemId } }
        );
        return response.data;
    } catch (error) {
        logger.warn("[AudioMuse] get_score failed:", error);
        return null;
    }
}

export async function analyzeTrackWithAudioMuse(
    track: AudioMuseTrackCandidate,
    baseUrl = DEFAULT_AUDIO_MUSE_URL
) {
    const resolvedUrl = baseUrl || DEFAULT_AUDIO_MUSE_URL;
    const title = track.displayTitle?.trim() || track.title;
    const artistName = track.artistName;

    await prisma.track.update({
        where: { id: track.id },
        data: {
            analysisStatus: "processing",
            analysisStartedAt: new Date(),
        },
    });

    let itemId = track.audioMuseItemId ?? null;
    if (!itemId) {
        const searchResult = await searchAudioMuseTrack(
            resolvedUrl,
            title,
            artistName
        );
        if (!searchResult?.item_id) {
            const errorMessage = `AudioMuse lookup failed for "${artistName} - ${title}"`;
            await prisma.track.update({
                where: { id: track.id },
                data: {
                    analysisStatus: "failed",
                    analysisError: errorMessage,
                    analysisStartedAt: null,
                    analysisRetryCount: { increment: 1 },
                },
            });
            return { status: "failed", error: errorMessage };
        }
        itemId = searchResult.item_id;
    }

    const score = await getAudioMuseScore(resolvedUrl, itemId);
    if (!score) {
        const errorMessage = `AudioMuse score not available for "${artistName} - ${title}"`;
        await prisma.track.update({
            where: { id: track.id },
            data: {
                analysisStatus: "failed",
                analysisError: errorMessage,
                analysisStartedAt: null,
                analysisRetryCount: { increment: 1 },
            },
        });
        return { status: "failed", error: errorMessage };
    }

    const parsed = parseAudioMuseScore(score);

    await prisma.track.update({
        where: { id: track.id },
        data: {
            audioMuseItemId: itemId,
            bpm: parsed.bpm,
            key: parsed.key,
            keyScale: parsed.keyScale,
            energy: parsed.energy,
            danceability: parsed.danceability,
            danceabilityMl: parsed.danceability,
            valence: parsed.valence,
            arousal: parsed.arousal,
            moodHappy: parsed.moodHappy,
            moodSad: parsed.moodSad,
            moodRelaxed: parsed.moodRelaxed,
            moodAggressive: parsed.moodAggressive,
            moodParty: parsed.moodParty,
            moodTags: parsed.moodTags,
            essentiaGenres: parsed.essentiaGenres,
            analysisStatus: "completed",
            analysisMode: "enhanced",
            analysisVersion: "audiomuse",
            analyzedAt: new Date(),
            analysisError: null,
            analysisStartedAt: null,
            analysisRetryCount: 0,
        },
    });

    return { status: "completed", itemId };
}

export async function analyzeTracksWithAudioMuse(
    tracks: AudioMuseTrackCandidate[],
    baseUrl = DEFAULT_AUDIO_MUSE_URL,
    concurrency = 2
) {
    const limit = pLimit(Math.max(1, concurrency));
    const results = await Promise.allSettled(
        tracks.map((track) =>
            limit(() => analyzeTrackWithAudioMuse(track, baseUrl))
        )
    );

    const completed = results.filter(
        (result) =>
            result.status === "fulfilled" &&
            result.value.status === "completed"
    ).length;
    const failed = results.length - completed;

    return { completed, failed };
}
