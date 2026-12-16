-- SOCIA database schema. Every statement is idempotent: it runs safely on every boot.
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

-- ============================================================================
-- SOCIA ADMIN (separate admin accounts, sessions, audit, moderation, settings)
-- ============================================================================
CREATE TABLE IF NOT EXISTS admin_users(
 id SERIAL PRIMARY KEY,
 username TEXT UNIQUE NOT NULL,
 display_name TEXT,
 password_hash TEXT NOT NULL,
 role TEXT NOT NULL DEFAULT 'moderator' CHECK(role IN ('owner','admin','moderator','support','analyst')),
 permissions TEXT[] NOT NULL DEFAULT '{}',
 is_active BOOLEAN NOT NULL DEFAULT TRUE,
 totp_secret TEXT,
 totp_pending_secret TEXT,
 totp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
 backup_codes TEXT[] NOT NULL DEFAULT '{}',
 failed_logins INT NOT NULL DEFAULT 0,
 locked_until TIMESTAMPTZ,
 last_login_at TIMESTAMPTZ,
 created_by INT,
 created_at TIMESTAMPTZ DEFAULT now(),
 updated_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS admin_sessions(
 id BIGSERIAL PRIMARY KEY,
 admin_id INT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
 token_hash TEXT UNIQUE NOT NULL,
 ip TEXT, user_agent TEXT,
 created_at TIMESTAMPTZ DEFAULT now(),
 expires_at TIMESTAMPTZ NOT NULL,
 revoked_at TIMESTAMPTZ);
CREATE TABLE IF NOT EXISTS admin_audit_log(
 id BIGSERIAL PRIMARY KEY,
 admin_id INT REFERENCES admin_users(id) ON DELETE SET NULL,
 actor_username TEXT,
 action TEXT NOT NULL,
 target_type TEXT,
 target_id TEXT,
 details JSONB NOT NULL DEFAULT '{}'::jsonb,
 ip TEXT,
 created_at TIMESTAMPTZ DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_admin ON admin_sessions(admin_id);

ALTER TABLE users ADD COLUMN IF NOT EXISTS moderation_status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE users ADD COLUMN IF NOT EXISTS moderation_reason TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS moderated_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS moderated_by INT;

CREATE TABLE IF NOT EXISTS reports(
 id SERIAL PRIMARY KEY,
 reporter_id INT REFERENCES users(id) ON DELETE SET NULL,
 target_type TEXT NOT NULL CHECK(target_type IN ('post','comment','story','user','message')),
 target_id TEXT NOT NULL,
 reason TEXT NOT NULL,
 details TEXT NOT NULL DEFAULT '',
 status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','reviewing','resolved','dismissed')),
 resolved_by INT REFERENCES admin_users(id) ON DELETE SET NULL,
 resolution_note TEXT,
 created_at TIMESTAMPTZ DEFAULT now(),
 resolved_at TIMESTAMPTZ);
CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status, created_at DESC);

CREATE TABLE IF NOT EXISTS app_settings(
 key TEXT PRIMARY KEY,
 value JSONB NOT NULL,
 updated_by INT REFERENCES admin_users(id) ON DELETE SET NULL,
 updated_at TIMESTAMPTZ DEFAULT now());

CREATE TABLE IF NOT EXISTS communities(
 id SERIAL PRIMARY KEY,
 slug TEXT UNIQUE NOT NULL,
 name TEXT NOT NULL,
 description TEXT NOT NULL DEFAULT '',
 kind TEXT NOT NULL DEFAULT 'group' CHECK(kind IN ('group','tag')),
 visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public','private')),
 owner_id INT REFERENCES users(id) ON DELETE SET NULL,
 is_active BOOLEAN NOT NULL DEFAULT TRUE,
 created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS community_members(
 community_id INT REFERENCES communities(id) ON DELETE CASCADE,
 user_id INT REFERENCES users(id) ON DELETE CASCADE,
 role TEXT NOT NULL DEFAULT 'member',
 joined_at TIMESTAMPTZ DEFAULT now(),
 PRIMARY KEY(community_id, user_id));

-- ============================================================================
-- ECONOMY FOUNDATION (dormant: every flag defaults FALSE and is locked by the
-- ECONOMY_ENABLED master switch; no payment/charging/withdrawal code exists)
-- ============================================================================
CREATE TABLE IF NOT EXISTS feature_flags(
 key TEXT PRIMARY KEY,
 enabled BOOLEAN NOT NULL DEFAULT FALSE,
 label TEXT, description TEXT,
 category TEXT NOT NULL DEFAULT 'economy',
 updated_by INT REFERENCES admin_users(id) ON DELETE SET NULL,
 updated_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS plans(
 id SERIAL PRIMARY KEY,
 code TEXT UNIQUE NOT NULL,
 name TEXT NOT NULL,
 tier TEXT NOT NULL CHECK(tier IN ('vip','pro','business')),
 features JSONB NOT NULL DEFAULT '[]'::jsonb,
 price_cents INT,
 currency TEXT,
 billing_period TEXT,
 is_active BOOLEAN NOT NULL DEFAULT FALSE,
 created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS subscriptions(
 id BIGSERIAL PRIMARY KEY,
 user_id INT REFERENCES users(id) ON DELETE CASCADE,
 plan_id INT REFERENCES plans(id),
 status TEXT NOT NULL DEFAULT 'inactive' CHECK(status IN ('inactive','trialing','active','past_due','canceled','pending')),
 started_at TIMESTAMPTZ, current_period_end TIMESTAMPTZ, cancel_at_period_end BOOLEAN DEFAULT FALSE,
 created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS wallets(
 user_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 currency TEXT NOT NULL DEFAULT 'SOCIA_COIN',
 balance_cents BIGINT NOT NULL DEFAULT 0 CHECK(balance_cents >= 0),
 is_frozen BOOLEAN NOT NULL DEFAULT TRUE,
 created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS wallet_transactions(
 id BIGSERIAL PRIMARY KEY,
 user_id INT REFERENCES users(id) ON DELETE CASCADE,
 kind TEXT NOT NULL,
 amount_cents BIGINT NOT NULL,
 status TEXT NOT NULL DEFAULT 'disabled',
 reference TEXT,
 created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS gifts(
 id SERIAL PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
 price_cents INT, icon TEXT, is_active BOOLEAN NOT NULL DEFAULT FALSE);
CREATE TABLE IF NOT EXISTS promotions(
 id BIGSERIAL PRIMARY KEY,
 user_id INT REFERENCES users(id) ON DELETE SET NULL,
 post_id TEXT REFERENCES posts(id) ON DELETE SET NULL,
 status TEXT NOT NULL DEFAULT 'disabled',
 budget_cents INT,
 created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS revenue_entries(
 id BIGSERIAL PRIMARY KEY,
 source TEXT NOT NULL, amount_cents BIGINT NOT NULL,
 currency TEXT, status TEXT NOT NULL DEFAULT 'disabled',
 created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS push_subscriptions(
 id BIGSERIAL PRIMARY KEY,
 user_id INT REFERENCES users(id) ON DELETE CASCADE,
 endpoint TEXT UNIQUE NOT NULL,
 p256dh TEXT NOT NULL,
 auth TEXT NOT NULL,
 user_agent TEXT,
 created_at TIMESTAMPTZ DEFAULT now());

-- Seed data (idempotent, never overwrites an existing value).
INSERT INTO feature_flags(key,label,description,category) VALUES
 ('vip_subscriptions','SOCIA VIP','اشتراك مميز للمستخدمين','subscriptions'),
 ('pro_subscriptions','SOCIA PRO','أدوات وتحليلات لصناع المحتوى','subscriptions'),
 ('business_accounts','SOCIA Business','حسابات وأدوات الشركات والمتاجر','subscriptions'),
 ('post_promotions','ترويج المنشورات','ترويج المنشورات والإعلانات المدفوعة','ads'),
 ('digital_gifts','الهدايا الرقمية','الهدايا والعملات الافتراضية لصناع المحتوى','gifts'),
 ('paid_communities','المجتمعات المدفوعة','المجتمعات الخاصة المدفوعة','communities'),
 ('socia_wallet','SOCIA Wallet','محفظة الأرصدة والعملات والهدايا والاشتراكات','wallet'),
 ('payments','المدفوعات','قبض المدفوعات من المستخدمين','payments'),
 ('payouts','السحب والأرباح','سحب الأرباح وتحويل الأموال','payouts')
ON CONFLICT (key) DO NOTHING;
INSERT INTO plans(code,name,tier,features,price_cents,currency,billing_period,is_active) VALUES
 ('vip_monthly','SOCIA VIP','vip','["شارة مميزة","ميزات إضافية قادمة"]'::jsonb,NULL,NULL,NULL,FALSE),
 ('pro_monthly','SOCIA PRO','pro','["أدوات صناع المحتوى","تحليلات متقدمة"]'::jsonb,NULL,NULL,NULL,FALSE),
 ('business_monthly','SOCIA Business','business','["أدوات الشركات والمتاجر","حسابات موثقة"]'::jsonb,NULL,NULL,NULL,FALSE)
ON CONFLICT (code) DO NOTHING;
INSERT INTO gifts(code,name,price_cents,icon,is_active) VALUES
 ('rose','وردة','0','🌹',FALSE),('star','نجمة','0','⭐',FALSE),('crown','تاج','0','👑',FALSE)
ON CONFLICT (code) DO NOTHING;

-- ============================================================================
-- SOCIA COMMUNITY STANDARDS & CONTENT MODERATION (pre-publication review)
-- ============================================================================
ALTER TABLE posts ADD COLUMN IF NOT EXISTS moderation_status TEXT NOT NULL DEFAULT 'approved';
ALTER TABLE comments ADD COLUMN IF NOT EXISTS moderation_status TEXT NOT NULL DEFAULT 'approved';
ALTER TABLE stories ADD COLUMN IF NOT EXISTS moderation_status TEXT NOT NULL DEFAULT 'approved';
ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_until TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS restricted_until TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS restriction_reason TEXT;

CREATE TABLE IF NOT EXISTS moderation_items(
 id BIGSERIAL PRIMARY KEY,
 content_type TEXT NOT NULL CHECK(content_type IN ('post','comment','story','profile','message')),
 content_id TEXT,
 parent_id TEXT,
 user_id INT REFERENCES users(id) ON DELETE SET NULL,
 username TEXT,
 payload JSONB NOT NULL DEFAULT '{}'::jsonb,
 text_snapshot TEXT NOT NULL DEFAULT '',
 text_hash TEXT,
 status TEXT NOT NULL DEFAULT 'review' CHECK(status IN ('approved','rejected','needs_edit','review','removed')),
 decision TEXT,
 severity TEXT NOT NULL DEFAULT 'none' CHECK(severity IN ('none','low','medium','high','critical')),
 categories TEXT[] NOT NULL DEFAULT '{}',
 reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
 matched JSONB NOT NULL DEFAULT '[]'::jsonb,
 media_path TEXT,
 media_type TEXT,
 media_scanned BOOLEAN NOT NULL DEFAULT FALSE,
 media_notes TEXT,
 source TEXT NOT NULL DEFAULT 'auto',
 is_published BOOLEAN NOT NULL DEFAULT FALSE,
 reviewed_by INT REFERENCES admin_users(id) ON DELETE SET NULL,
 reviewed_at TIMESTAMPTZ,
 review_note TEXT,
 appeal_status TEXT CHECK(appeal_status IN ('open','accepted','rejected')),
 created_at TIMESTAMPTZ DEFAULT now(),
 updated_at TIMESTAMPTZ DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_mod_items_status ON moderation_items(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mod_items_user ON moderation_items(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mod_items_content ON moderation_items(content_id);
CREATE INDEX IF NOT EXISTS idx_mod_items_hash ON moderation_items(user_id, text_hash);

CREATE TABLE IF NOT EXISTS moderation_decisions(
 id BIGSERIAL PRIMARY KEY,
 item_id BIGINT REFERENCES moderation_items(id) ON DELETE CASCADE,
 admin_id INT REFERENCES admin_users(id) ON DELETE SET NULL,
 actor_username TEXT,
 actor_role TEXT,
 action TEXT NOT NULL,
 from_status TEXT,
 to_status TEXT,
 note TEXT,
 created_at TIMESTAMPTZ DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_mod_decisions_item ON moderation_decisions(item_id, created_at DESC);

CREATE TABLE IF NOT EXISTS moderation_appeals(
 id BIGSERIAL PRIMARY KEY,
 item_id BIGINT NOT NULL REFERENCES moderation_items(id) ON DELETE CASCADE,
 user_id INT REFERENCES users(id) ON DELETE SET NULL,
 message TEXT NOT NULL DEFAULT '',
 status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','accepted','rejected')),
 resolution_note TEXT,
 resolved_by INT REFERENCES admin_users(id) ON DELETE SET NULL,
 resolved_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_mod_appeals_status ON moderation_appeals(status, created_at DESC);

CREATE TABLE IF NOT EXISTS user_sanctions(
 id BIGSERIAL PRIMARY KEY,
 user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 type TEXT NOT NULL CHECK(type IN ('warning','content_removal','feature_restriction','suspension','ban')),
 categories TEXT[] NOT NULL DEFAULT '{}',
 reason TEXT NOT NULL DEFAULT '',
 item_id BIGINT REFERENCES moderation_items(id) ON DELETE SET NULL,
 source TEXT NOT NULL DEFAULT 'auto' CHECK(source IN ('auto','human')),
 issued_by INT REFERENCES admin_users(id) ON DELETE SET NULL,
 issued_by_username TEXT,
 starts_at TIMESTAMPTZ DEFAULT now(),
 expires_at TIMESTAMPTZ,
 is_active BOOLEAN NOT NULL DEFAULT TRUE,
 lifted_by INT REFERENCES admin_users(id) ON DELETE SET NULL,
 lifted_at TIMESTAMPTZ,
 needs_review BOOLEAN NOT NULL DEFAULT FALSE,
 created_at TIMESTAMPTZ DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_sanctions_user ON user_sanctions(user_id, created_at DESC);

-- Performance indexes for feed, comments, messages, notifications (additive, safe on existing data).
CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_posts_user ON posts(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_likes_post ON likes(post_id);
CREATE INDEX IF NOT EXISTS idx_comments_post ON comments(post_id, created_at);
CREATE INDEX IF NOT EXISTS idx_follows_following ON follows(following_id);
CREATE INDEX IF NOT EXISTS idx_follows_follower ON follows(follower_id);
CREATE INDEX IF NOT EXISTS idx_saves_user ON saves(user_id);
CREATE INDEX IF NOT EXISTS idx_messages_from ON messages(from_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(to_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stories_created ON stories(created_at DESC);

-- ---- Security & privacy hardening (additive, idempotent) ----
ALTER TABLE follows ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'accepted';
ALTER TABLE follows ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();
DO $$ BEGIN
  ALTER TABLE follows ADD CONSTRAINT follows_status_chk CHECK (status IN ('pending','accepted'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS user_blocks(
  blocker_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY(blocker_id, blocked_id),
  CHECK(blocker_id <> blocked_id));
CREATE INDEX IF NOT EXISTS idx_blocks_blocked ON user_blocks(blocked_id);
CREATE INDEX IF NOT EXISTS idx_follows_status ON follows(following_id, status);
CREATE INDEX IF NOT EXISTS idx_users_username_lower ON users (lower(username));
