-- WISAL database schema. Every statement is idempotent: it runs safely on every boot.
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

-- Durable media store (used when STORAGE_DRIVER=db, the default when no S3 bucket is configured).
CREATE TABLE IF NOT EXISTS media_files(
 name TEXT PRIMARY KEY,
 user_id INT REFERENCES users(id) ON DELETE SET NULL,
 content_type TEXT NOT NULL,
 size BIGINT NOT NULL,
 data BYTEA NOT NULL,
 created_at TIMESTAMPTZ DEFAULT now());
ALTER TABLE stories ADD COLUMN IF NOT EXISTS content_type TEXT;
CREATE TABLE IF NOT EXISTS story_views(
 story_id TEXT REFERENCES stories(id) ON DELETE CASCADE,
 user_id INT REFERENCES users(id) ON DELETE CASCADE,
 viewed_at TIMESTAMPTZ DEFAULT now(),
 PRIMARY KEY(story_id,user_id));

CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_posts_user ON posts(user_id);
CREATE INDEX IF NOT EXISTS idx_likes_post ON likes(post_id);
CREATE INDEX IF NOT EXISTS idx_comments_post ON comments(post_id);
CREATE INDEX IF NOT EXISTS idx_saves_user ON saves(user_id);
CREATE INDEX IF NOT EXISTS idx_follows_following ON follows(following_id);
CREATE INDEX IF NOT EXISTS idx_messages_from ON messages(from_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(to_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stories_created ON stories(created_at DESC);

-- Session invalidation version (incremented on logout / password change).
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INT NOT NULL DEFAULT 0;

-- Follow requests for private accounts.
CREATE TABLE IF NOT EXISTS follow_requests(
 requester_id INT REFERENCES users(id) ON DELETE CASCADE,
 target_id INT REFERENCES users(id) ON DELETE CASCADE,
 created_at TIMESTAMPTZ DEFAULT now(),
 PRIMARY KEY(requester_id,target_id), CHECK(requester_id<>target_id));
CREATE INDEX IF NOT EXISTS idx_follow_requests_target ON follow_requests(target_id, created_at DESC);

-- Case-insensitive unique usernames. Created only when existing data has no
-- case-insensitive duplicates; existing usernames are NEVER renamed automatically.
-- If duplicates exist this block only emits a notice; run `npm run check:usernames`.
DO $$
DECLARE dup_groups INT;
BEGIN
  IF to_regclass('users_username_lower_key') IS NULL THEN
    SELECT count(*) INTO dup_groups FROM (
      SELECT lower(username) FROM users GROUP BY lower(username) HAVING count(*)>1
    ) d;
    IF dup_groups = 0 THEN
      EXECUTE 'CREATE UNIQUE INDEX users_username_lower_key ON users(lower(username))';
    ELSE
      RAISE NOTICE 'username case-insensitive duplicates found (% groups); unique index skipped, no usernames were changed', dup_groups;
    END IF;
  END IF;
END $$;
