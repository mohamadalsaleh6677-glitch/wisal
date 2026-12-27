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
-- Media ownership/context registry + lookup indexes for the access policy (public vs private/signed).
CREATE TABLE IF NOT EXISTS media_access(
 name TEXT PRIMARY KEY,
 owner_id INT REFERENCES users(id) ON DELETE SET NULL,
 context TEXT NOT NULL DEFAULT 'unknown',
 created_at TIMESTAMPTZ NOT NULL DEFAULT now());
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

-- ===== v3: conversation icons, imported content attribution, content sources & review queue =====
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_system BOOLEAN NOT NULL DEFAULT FALSE;
-- One row per (viewer, peer): each side of a conversation picks its own icon and never sees the other's.
CREATE TABLE IF NOT EXISTS conversation_prefs(
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  peer_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  icon_key TEXT,
  icon_url TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id, peer_id),
  CHECK (user_id <> peer_id),
  CHECK (icon_key IS NOT NULL OR icon_url IS NOT NULL));
CREATE INDEX IF NOT EXISTS idx_conv_prefs_icon ON conversation_prefs(icon_url) WHERE icon_url IS NOT NULL;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS source_id INT;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS source_name TEXT;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS source_author TEXT;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS source_url TEXT;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS embed_url TEXT;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS source_license TEXT;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS embed_only BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS category TEXT;
CREATE TABLE IF NOT EXISTS content_sources(
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('rss','youtube','instagram','tiktok','stock','creator','manual')),
  feed_url TEXT,
  homepage_url TEXT,
  license_type TEXT NOT NULL DEFAULT 'unknown',
  license_note TEXT,
  categories JSONB NOT NULL DEFAULT '[]'::jsonb,
  default_section TEXT NOT NULL DEFAULT 'explore',
  license_expires_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  status TEXT NOT NULL DEFAULT 'pending',
  last_sync_at TIMESTAMPTZ,
  last_error TEXT,
  created_by INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS import_items(
  id SERIAL PRIMARY KEY,
  source_id INT NOT NULL REFERENCES content_sources(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  author TEXT,
  thumbnail_url TEXT,
  summary TEXT,
  embed_only BOOLEAN NOT NULL DEFAULT FALSE,
  section TEXT,
  category TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','removed','failed')),
  decision_reason TEXT,
  decided_by INT,
  decided_at TIMESTAMPTZ,
  post_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(source_id, external_id));
CREATE INDEX IF NOT EXISTS import_items_status_idx ON import_items(status);
CREATE INDEX IF NOT EXISTS idx_users_username_lower ON users (lower(username));

-- ================= SOCIA Self-Healing & Autonomous Monitoring (additive) =================
CREATE TABLE IF NOT EXISTS sys_metrics(
 id BIGSERIAL PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 cpu_pct REAL, mem_pct REAL, rss_mb REAL, heap_mb REAL, loop_lag_ms REAL,
 db_ok BOOLEAN, db_latency_ms REAL, db_connections INT, db_size_mb REAL,
 req_total INT DEFAULT 0, req_errors INT DEFAULT 0, p95_ms REAL, error_rate REAL,
 socket_ok BOOLEAN, online_users INT DEFAULT 0, outbox_pending INT DEFAULT 0,
 backups_total INT DEFAULT 0, backups_failed INT DEFAULT 0, upload_failures INT DEFAULT 0,
 disk_pct REAL, shedding BOOLEAN DEFAULT FALSE);
CREATE INDEX IF NOT EXISTS idx_sys_metrics_created ON sys_metrics(created_at DESC);

CREATE TABLE IF NOT EXISTS sys_incidents(
 id BIGSERIAL PRIMARY KEY, fingerprint TEXT NOT NULL, kind TEXT NOT NULL, severity TEXT NOT NULL,
 title TEXT NOT NULL, detail TEXT, status TEXT NOT NULL DEFAULT 'open',
 occurrences INT NOT NULL DEFAULT 1, first_seen TIMESTAMPTZ NOT NULL DEFAULT now(), last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
 resolved_at TIMESTAMPTZ, repair_attempts INT NOT NULL DEFAULT 0, next_retry_at TIMESTAMPTZ,
 needs_human BOOLEAN NOT NULL DEFAULT FALSE, meta JSONB NOT NULL DEFAULT '{}'::jsonb);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sys_incidents_open_fp ON sys_incidents(fingerprint) WHERE status IN ('open','repairing');
CREATE INDEX IF NOT EXISTS idx_sys_incidents_last ON sys_incidents(last_seen DESC);

CREATE TABLE IF NOT EXISTS sys_repairs(
 id BIGSERIAL PRIMARY KEY, incident_id BIGINT REFERENCES sys_incidents(id) ON DELETE SET NULL,
 action TEXT NOT NULL, actor TEXT NOT NULL DEFAULT 'auto-healer', approved_by TEXT,
 status TEXT NOT NULL, detail JSONB NOT NULL DEFAULT '{}'::jsonb, verify JSONB NOT NULL DEFAULT '{}'::jsonb,
 started_at TIMESTAMPTZ NOT NULL DEFAULT now(), finished_at TIMESTAMPTZ);
CREATE INDEX IF NOT EXISTS idx_sys_repairs_started ON sys_repairs(started_at DESC);

CREATE TABLE IF NOT EXISTS sys_alerts(
 id BIGSERIAL PRIMARY KEY, incident_id BIGINT REFERENCES sys_incidents(id) ON DELETE SET NULL,
 event TEXT NOT NULL, severity TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending', channel TEXT, attempts INT NOT NULL DEFAULT 0, last_error TEXT,
 delivered_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_sys_alerts_created ON sys_alerts(created_at DESC);

CREATE TABLE IF NOT EXISTS sys_repair_state(
 action TEXT PRIMARY KEY, consecutive_failures INT NOT NULL DEFAULT 0, total_failures INT NOT NULL DEFAULT 0,
 total_success INT NOT NULL DEFAULT 0, circuit_open_until TIMESTAMPTZ, last_run_at TIMESTAMPTZ, last_result TEXT,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS sys_approvals(
 id BIGSERIAL PRIMARY KEY, incident_id BIGINT, action TEXT NOT NULL, params JSONB NOT NULL DEFAULT '{}'::jsonb,
 reason TEXT, status TEXT NOT NULL DEFAULT 'pending', requested_by TEXT NOT NULL DEFAULT 'auto-healer',
 decided_by TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), decided_at TIMESTAMPTZ);

CREATE TABLE IF NOT EXISTS sys_error_groups(
 id BIGSERIAL PRIMARY KEY, signature TEXT UNIQUE NOT NULL, sample TEXT, source TEXT,
 count INT NOT NULL DEFAULT 1, first_seen TIMESTAMPTZ NOT NULL DEFAULT now(), last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
 diagnosis JSONB NOT NULL DEFAULT '{}'::jsonb);

CREATE TABLE IF NOT EXISTS notification_outbox(
 id BIGSERIAL PRIMARY KEY, dedupe_key TEXT UNIQUE, user_id INT NOT NULL, actor_id INT, type TEXT NOT NULL, post_id TEXT,
 status TEXT NOT NULL DEFAULT 'pending', attempts INT NOT NULL DEFAULT 0, last_error TEXT,
 next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(), created_at TIMESTAMPTZ NOT NULL DEFAULT now(), delivered_at TIMESTAMPTZ);
CREATE INDEX IF NOT EXISTS idx_notif_outbox_pending ON notification_outbox(status, next_attempt_at);

-- ==========================================================================
-- Phase 2B: realtime messaging, attachments, receipts, groups, calls (all additive)
-- ==========================================================================
ALTER TABLE messages ADD COLUMN IF NOT EXISTS kind TEXT DEFAULT 'text';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_path TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_mime TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_name TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_size INT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS duration_seconds REAL;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_to TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS group_id TEXT;
CREATE INDEX IF NOT EXISTS idx_messages_group_created ON messages(group_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_unread ON messages(to_id, read_at) WHERE group_id IS NULL;
-- S4: unread counters / mark-read update need (to_id, from_id) over only unread live 1:1 messages.
CREATE INDEX IF NOT EXISTS idx_messages_unread_peer ON messages(to_id, from_id) WHERE read_at IS NULL AND group_id IS NULL AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS chat_groups(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  avatar_url TEXT,
  owner_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS chat_group_members(
  group_id TEXT NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member',
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_read_at TIMESTAMPTZ,
  PRIMARY KEY(group_id, user_id));
CREATE INDEX IF NOT EXISTS idx_chat_group_members_user ON chat_group_members(user_id);

-- Call log + signalling bookkeeping. Media is peer-to-peer (WebRTC); nothing is recorded here.
CREATE TABLE IF NOT EXISTS calls(
  id TEXT PRIMARY KEY,
  caller_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  callee_id INT REFERENCES users(id) ON DELETE CASCADE,
  group_id TEXT,
  kind TEXT NOT NULL DEFAULT 'audio',
  status TEXT NOT NULL DEFAULT 'ringing',
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  answered_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  duration_s INT,
  callee_seen BOOLEAN NOT NULL DEFAULT FALSE);
CREATE INDEX IF NOT EXISTS idx_calls_caller ON calls(caller_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_calls_callee ON calls(callee_id, started_at DESC);


-- ================= External monitor heartbeats (independent 24/7 probe, additive) =================
CREATE TABLE IF NOT EXISTS sys_external_heartbeats(
 id BIGSERIAL PRIMARY KEY, source TEXT NOT NULL DEFAULT 'external-monitor', target TEXT,
 ok BOOLEAN NOT NULL, latency_ms REAL, version TEXT, status TEXT,
 consecutive_failures INT NOT NULL DEFAULT 0,
 checked_at TIMESTAMPTZ NOT NULL DEFAULT now(), received_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_sys_ext_hb_received ON sys_external_heartbeats(received_at DESC);

-- ===== S2: shared coordination for multi-instance deployments (SHARED_STATE_DRIVER=pg) =====
-- Idle in the default memory mode. Shared fixed-window rate-limit buckets and TTL leader locks.
CREATE TABLE IF NOT EXISTS shared_rate_limits(
  bucket_key TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  hits INT NOT NULL DEFAULT 0,
  reset_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY(bucket_key, window_start));
CREATE INDEX IF NOT EXISTS idx_shared_rate_limits_reset ON shared_rate_limits(reset_at);
CREATE TABLE IF NOT EXISTS leader_locks(
  name TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now());

-- ===== Server-side sessions (A3): logout revocation + shorter-lived JWTs =====
CREATE TABLE IF NOT EXISTS user_sessions(
 id TEXT PRIMARY KEY,              -- sha256(session id); the raw id lives only inside the JWT
 user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 expires_at TIMESTAMPTZ NOT NULL,
 last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 revoked_at TIMESTAMPTZ,
 user_agent TEXT,
 ip TEXT);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions(expires_at);

-- ===== Feed & query performance (A6): composite indexes for keyset feed + aggregated counts =====
CREATE INDEX IF NOT EXISTS idx_posts_feed ON posts(moderation_status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_posts_kind_feed ON posts(kind, moderation_status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_posts_user_feed ON posts(user_id, moderation_status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_likes_post_user ON likes(post_id, user_id);
CREATE INDEX IF NOT EXISTS idx_comments_post_approved ON comments(post_id, created_at) WHERE moderation_status = 'approved';
CREATE INDEX IF NOT EXISTS idx_saves_post_user ON saves(post_id, user_id);
CREATE INDEX IF NOT EXISTS idx_follows_follower_status ON follows(follower_id, status, following_id);
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications(user_id) WHERE is_read = FALSE;
CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(from_id, to_id, created_at DESC) WHERE group_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_messages_pair_rev ON messages(to_id, from_id, created_at DESC) WHERE group_id IS NULL;

-- ===== Media access lookup indexes (moved here so every column exists before the index is created) =====
CREATE INDEX IF NOT EXISTS idx_messages_media ON messages(media_path) WHERE media_path IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_posts_media ON posts(media_path) WHERE media_path IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stories_media ON stories(media_path) WHERE media_path IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_avatar ON users(avatar_url) WHERE avatar_url IS NOT NULL;

-- ===== Stage 2.1 additions (audit follow-up) — additive only, safe on existing data =====
-- Collections (saved-post folders), close friends, per-story audience lists, story archive flag,
-- post pinning + view counter, profile cover. No column is dropped or renamed anywhere.
ALTER TABLE users ADD COLUMN IF NOT EXISTS cover_url TEXT;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS view_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS pinned_at TIMESTAMPTZ;
ALTER TABLE stories ADD COLUMN IF NOT EXISTS audience TEXT NOT NULL DEFAULT 'public';
ALTER TABLE stories ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS collections(
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_collections_user ON collections(user_id, created_at);

CREATE TABLE IF NOT EXISTS collection_items(
  collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (collection_id, post_id));

CREATE TABLE IF NOT EXISTS close_friends(
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  friend_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, friend_id));
CREATE INDEX IF NOT EXISTS idx_close_friends_friend ON close_friends(friend_id);

-- Per-story audience: mode='allow' (custom list) or mode='hide' (hidden from these people).
CREATE TABLE IF NOT EXISTS story_audience(
  story_id TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('allow','hide')),
  PRIMARY KEY (story_id, user_id, mode));

-- One row per signed-in viewer per post (keeps the counter honest); anonymous views are counted once per request.
CREATE TABLE IF NOT EXISTS post_views(
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (post_id, user_id));

CREATE INDEX IF NOT EXISTS idx_posts_pinned ON posts(user_id, pinned_at DESC) WHERE pinned_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_collection_items_post ON collection_items(post_id);

-- ============================================================================
-- Wave1 (multi-instance local): PostgreSQL-backed Socket.IO adapter + shared presence
-- ============================================================================
-- Payload storage for messages above PostgreSQL NOTIFY's 8000-byte limit (official
-- @socket.io/postgres-adapter). Rows older than ~30s are cleaned by the adapter itself.
CREATE TABLE IF NOT EXISTS socket_io_attachments(
  id BIGSERIAL PRIMARY KEY,
  created_at TIMESTAMPTZ DEFAULT now(),
  payload BYTEA);

-- Shared presence: one row per live socket per instance. Deleted on disconnect, refreshed by a
-- heartbeat, and ignored after PRESENCE_TTL_MS so rows of a crashed instance expire on their own.
CREATE TABLE IF NOT EXISTS shared_presence(
  instance_id TEXT NOT NULL,
  socket_id TEXT NOT NULL,
  user_id INT NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(instance_id, socket_id));
CREATE INDEX IF NOT EXISTS idx_shared_presence_user ON shared_presence(user_id, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_shared_presence_seen ON shared_presence(last_seen_at);

-- ============================================================================
-- On-demand translation cache (POST /api/translate)
-- ============================================================================
-- One row per (source language, target language, normalised text hash). Originals stay in their own
-- tables untouched; a row here only remembers a translation so the same text is not sent to the
-- configured provider twice. Unused rows are removed by retention after TRANSLATE_CACHE_DAYS (30).
CREATE TABLE IF NOT EXISTS translation_cache(
  id BIGSERIAL PRIMARY KEY,
  cache_key TEXT NOT NULL UNIQUE,
  source_lang TEXT NOT NULL,
  target_lang TEXT NOT NULL,
  provider TEXT NOT NULL,
  translated_text TEXT NOT NULL,
  hits INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_translation_cache_used ON translation_cache(last_used_at);

-- ============================================================================
-- Backblaze B2 direct media (Staging only; enabled by B2_STORAGE_ENABLED, default OFF).
-- Additive and independent from media_files: legacy media rows are never touched or migrated.
-- ============================================================================
CREATE TABLE IF NOT EXISTS b2_media(
  id BIGSERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL UNIQUE,
  original_name TEXT,
  content_type TEXT NOT NULL,
  expected_size BIGINT NOT NULL CHECK (expected_size > 0),
  expected_sha256 TEXT NOT NULL,
  verified_size BIGINT,
  verified_sha256 TEXT,
  verified_type TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','ready','failed','deleted')),
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','public')),
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  upload_expires_at TIMESTAMPTZ NOT NULL,
  ready_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_b2_media_user ON b2_media(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_b2_media_state ON b2_media(state);
CREATE INDEX IF NOT EXISTS idx_b2_media_pending_expiry ON b2_media(upload_expires_at) WHERE state='pending';

CREATE TABLE IF NOT EXISTS b2_quota_events(
  id BIGSERIAL PRIMARY KEY,
  threshold_bytes BIGINT NOT NULL UNIQUE,
  threshold_label TEXT NOT NULL,
  used_bytes BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
