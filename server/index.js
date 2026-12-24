import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Database } from 'bun:sqlite';
import { betterAuth } from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';

const DB_PATH = process.env.DB_PATH || '/data/musicas.db';
mkdirSync(dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH, { create: true });
db.exec('PRAGMA journal_mode = WAL;');

db.exec(`
    CREATE TABLE IF NOT EXISTS musicas_user_data (
        user_id TEXT PRIMARY KEY,
        username TEXT UNIQUE,
        display_name TEXT,
        avatar_url TEXT,
        banner_url TEXT,
        status TEXT,
        about TEXT,
        website TEXT,
        privacy_playlists TEXT DEFAULT 'public',
        privacy_lastfm TEXT DEFAULT 'public',
        lastfm_username TEXT,
        librefm_username TEXT,
        favorite_albums TEXT DEFAULT '[]',
        library TEXT DEFAULT '{}',
        history TEXT DEFAULT '[]',
        user_playlists TEXT DEFAULT '{}',
        user_folders TEXT DEFAULT '{}',
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
`);

const AUTH_URL = process.env.AUTH_URL || 'https://musica.danielalmeida.org';
const AUTH_SECRET = process.env.AUTH_SECRET || 'musicas-default-secret-change-in-production-32chars';

const socialProviders = {};
if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
    socialProviders.google = {
        clientId: process.env.GOOGLE_CLIENT_ID,
        clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    };
}

export const auth = betterAuth({
    database: db,
    baseURL: AUTH_URL,
    secret: AUTH_SECRET,
    trustedOrigins: [AUTH_URL, 'http://localhost:4173', 'http://localhost:5173'],
    emailAndPassword: {
        enabled: true,
    },
    socialProviders,
});

const { toBeCreated, toBeAdded, runMigrations } = await getMigrations(auth.options);
if (toBeCreated.length > 0 || toBeAdded.length > 0) {
    console.log('[Auth] Running Better Auth migrations...');
    await runMigrations();
    console.log('[Auth] Migrations completed.');
}

function json(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

function safeJsonParse(str, fallback) {
    if (!str) return fallback;
    try {
        return JSON.parse(str);
    } catch {
        return fallback;
    }
}

function ensureUserData(user) {
    let row = db.query('SELECT * FROM musicas_user_data WHERE user_id = ?').get(user.id);
    if (!row) {
        db.query(
            `INSERT INTO musicas_user_data (user_id, display_name, avatar_url) VALUES (?, ?, ?)`
        ).run(user.id, user.name || null, user.image || null);
        row = db.query('SELECT * FROM musicas_user_data WHERE user_id = ?').get(user.id);
    }
    return row;
}

function formatSyncResponse(row) {
    return {
        appUserId: row.user_id,
        profile: {
            username: row.username,
            display_name: row.display_name,
            avatar_url: row.avatar_url,
            banner: row.banner_url,
            status: row.status,
            about: row.about,
            website: row.website,
            privacy: {
                playlists: row.privacy_playlists || 'public',
                lastfm: row.privacy_lastfm || 'public',
            },
            lastfm_username: row.lastfm_username,
            librefm_username: row.librefm_username,
            favorite_albums: safeJsonParse(row.favorite_albums, []),
        },
        library: safeJsonParse(row.library, {}),
        history: safeJsonParse(row.history, []),
        userPlaylists: safeJsonParse(row.user_playlists, {}),
        userFolders: safeJsonParse(row.user_folders, {}),
    };
}

const API_PORT = Number(process.env.API_PORT || 3001);

Bun.serve({
    port: API_PORT,
    hostname: '127.0.0.1',
    async fetch(req) {
        const url = new URL(req.url);
        const path = url.pathname;

        if (path.startsWith('/api/auth')) {
            return auth.handler(req);
        }

        if (path === '/api/health') {
            return json({ ok: true });
        }

        if (path === '/api/me' && req.method === 'GET') {
            const session = await auth.api.getSession({ headers: req.headers });
            if (!session?.user) return json({ error: 'Unauthorized' }, 401);
            return json({ user: session.user });
        }

        if (path === '/api/sync') {
            const session = await auth.api.getSession({ headers: req.headers });
            if (!session?.user) return json({ error: 'Unauthorized' }, 401);

            const row = ensureUserData(session.user);

            if (req.method === 'GET') {
                return json(formatSyncResponse(row));
            }

            if (req.method === 'PATCH' || req.method === 'POST') {
                const body = await req.json().catch(() => ({}));
                const nextLibrary =
                    body.library !== undefined ? JSON.stringify(body.library) : row.library;
                const nextHistory =
                    body.history !== undefined ? JSON.stringify(body.history) : row.history;
                const nextPlaylists =
                    body.userPlaylists !== undefined ? JSON.stringify(body.userPlaylists) : row.user_playlists;
                const nextFolders =
                    body.userFolders !== undefined ? JSON.stringify(body.userFolders) : row.user_folders;

                db.query(
                    `UPDATE musicas_user_data
                     SET library = ?, history = ?, user_playlists = ?, user_folders = ?, updated_at = CURRENT_TIMESTAMP
                     WHERE user_id = ?`
                ).run(nextLibrary, nextHistory, nextPlaylists, nextFolders, session.user.id);

                const updated = db.query('SELECT * FROM musicas_user_data WHERE user_id = ?').get(session.user.id);
                return json(formatSyncResponse(updated));
            }
        }

        if (path === '/api/me/profile' && (req.method === 'PATCH' || req.method === 'POST')) {
            const session = await auth.api.getSession({ headers: req.headers });
            if (!session?.user) return json({ error: 'Unauthorized' }, 401);

            const row = ensureUserData(session.user);
            const body = await req.json().catch(() => ({}));

            const fields = {
                username: body.username !== undefined ? body.username : row.username,
                display_name: body.display_name !== undefined ? body.display_name : row.display_name,
                avatar_url: body.avatar_url !== undefined ? body.avatar_url : row.avatar_url,
                banner_url: body.banner_url !== undefined ? body.banner_url : row.banner_url,
                status: body.status !== undefined ? body.status : row.status,
                about: body.about !== undefined ? body.about : row.about,
                website: body.website !== undefined ? body.website : row.website,
                privacy_playlists:
                    body.privacy_playlists !== undefined ? body.privacy_playlists : row.privacy_playlists,
                privacy_lastfm: body.privacy_lastfm !== undefined ? body.privacy_lastfm : row.privacy_lastfm,
                lastfm_username:
                    body.lastfm_username !== undefined ? body.lastfm_username : row.lastfm_username,
                librefm_username:
                    body.librefm_username !== undefined ? body.librefm_username : row.librefm_username,
                favorite_albums:
                    body.favorite_albums !== undefined
                        ? JSON.stringify(body.favorite_albums)
                        : row.favorite_albums,
            };

            try {
                db.query(
                    `UPDATE musicas_user_data
                     SET username = ?, display_name = ?, avatar_url = ?, banner_url = ?, status = ?,
                         about = ?, website = ?, privacy_playlists = ?, privacy_lastfm = ?,
                         lastfm_username = ?, librefm_username = ?, favorite_albums = ?,
                         updated_at = CURRENT_TIMESTAMP
                     WHERE user_id = ?`
                ).run(
                    fields.username,
                    fields.display_name,
                    fields.avatar_url,
                    fields.banner_url,
                    fields.status,
                    fields.about,
                    fields.website,
                    fields.privacy_playlists,
                    fields.privacy_lastfm,
                    fields.lastfm_username,
                    fields.librefm_username,
                    fields.favorite_albums,
                    session.user.id
                );
            } catch (err) {
                return json({ error: err.message || 'Failed to update profile' }, 400);
            }

            return json({
                ...fields,
                favorite_albums: safeJsonParse(fields.favorite_albums, []),
            });
        }

        if (path.startsWith('/api/users/') && req.method === 'GET') {
            const username = decodeURIComponent(path.slice('/api/users/'.length));
            const row = db
                .query('SELECT * FROM musicas_user_data WHERE LOWER(username) = LOWER(?)')
                .get(username);
            if (!row) return json({ error: 'User not found' }, 404);

            return json({
                username: row.username,
                display_name: row.display_name,
                avatar_url: row.avatar_url,
                banner: row.banner_url,
                status: row.status,
                about: row.about,
                website: row.website,
                privacy: {
                    playlists: row.privacy_playlists || 'public',
                    lastfm: row.privacy_lastfm || 'public',
                },
                lastfm_username: row.privacy_lastfm === 'public' ? row.lastfm_username : null,
                favorite_albums: safeJsonParse(row.favorite_albums, []),
                user_playlists:
                    row.privacy_playlists === 'public' ? safeJsonParse(row.user_playlists, {}) : {},
            });
        }

        if (path.startsWith('/api/public/playlists/') && req.method === 'GET') {
            const uuid = decodeURIComponent(path.slice('/api/public/playlists/'.length));
            const rows = db
                .query("SELECT user_id, username, display_name, user_playlists FROM musicas_user_data WHERE privacy_playlists = 'public'")
                .all();
            for (const row of rows) {
                const playlists = safeJsonParse(row.user_playlists, {});
                if (playlists && playlists[uuid]) {
                    return json({
                        ...playlists[uuid],
                        owner: { username: row.username, display_name: row.display_name },
                    });
                }
            }
            return json({ error: 'Playlist not found' }, 404);
        }

        return json({ error: 'Not found' }, 404);
    },
});

console.log(`[Musicas API] Listening on 127.0.0.1:${API_PORT} (AUTH_URL=${AUTH_URL}, Google=${Boolean(socialProviders.google)})`);
