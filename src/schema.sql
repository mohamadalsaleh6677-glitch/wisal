CREATE TABLE IF NOT EXISTS users(
 id SERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, display_name TEXT,
 password_hash TEXT NOT NULL, avatar_url TEXT, bio TEXT DEFAULT '',
 is_founder BOOLEAN DEFAULT FALSE, created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS posts(
 id TEXT PRIMARY KEY, user_id INT REFERENCES users(id) ON DELETE CASCADE,
 kind TEXT CHECK(kind IN ('photo','video','reel','text')) NOT NULL,
 caption TEXT DEFAULT '', media_path TEXT, original_filename TEXT,
 duration_seconds REAL, created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS likes(
 user_id INT REFERENCES users(id) ON DELETE CASCADE,
 post_id TEXT REFERENCES posts(id) ON DELETE CASCADE,
 PRIMARY KEY(user_id,post_id));
CREATE TABLE IF NOT EXISTS comments(
 id SERIAL PRIMARY KEY, user_id INT REFERENCES users(id) ON DELETE CASCADE,
 post_id TEXT REFERENCES posts(id) ON DELETE CASCADE, body TEXT NOT NULL,
 created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS follows(
 follower_id INT REFERENCES users(id) ON DELETE CASCADE,
 following_id INT REFERENCES users(id) ON DELETE CASCADE,
 PRIMARY KEY(follower_id,following_id), CHECK(follower_id<>following_id));
CREATE TABLE IF NOT EXISTS saves(
 user_id INT REFERENCES users(id) ON DELETE CASCADE,
 post_id TEXT REFERENCES posts(id) ON DELETE CASCADE,
 PRIMARY KEY(user_id,post_id));
ALTER TABLE comments ADD COLUMN IF NOT EXISTS parent_id INT REFERENCES comments(id) ON DELETE CASCADE;
CREATE TABLE IF NOT EXISTS notifications(
 id SERIAL PRIMARY KEY, user_id INT REFERENCES users(id) ON DELETE CASCADE,
 actor_id INT REFERENCES users(id) ON DELETE CASCADE, type TEXT, post_id TEXT,
 is_read BOOLEAN DEFAULT FALSE, created_at TIMESTAMPTZ DEFAULT now());
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_private BOOLEAN DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS stories(id TEXT PRIMARY KEY,user_id INT REFERENCES users(id),media_path TEXT,created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,from_id INT,to_id INT,body TEXT,created_at TIMESTAMPTZ DEFAULT now());
