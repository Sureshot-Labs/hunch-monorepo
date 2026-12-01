CREATE TABLE curated_feed_profiles (
  id uuid PRIMARY KEY,
  display_name text NOT NULL,
  x_handle text NOT NULL,
  avatar_asset_id uuid REFERENCES content_assets(id) ON DELETE SET NULL,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (char_length(display_name) BETWEEN 1 AND 100),
  CHECK (x_handle ~ '^[A-Za-z0-9_]{1,15}$')
);

CREATE UNIQUE INDEX curated_feed_profiles_handle ON curated_feed_profiles(lower(x_handle));
CREATE INDEX curated_feed_profiles_admin_page ON curated_feed_profiles(created_at DESC,id DESC);
CREATE INDEX curated_feed_profiles_avatar ON curated_feed_profiles(avatar_asset_id)
  WHERE avatar_asset_id IS NOT NULL;

CREATE TABLE curated_feed_posts (
  id uuid PRIMARY KEY,
  profile_id uuid NOT NULL REFERENCES curated_feed_profiles(id) ON DELETE RESTRICT,
  body text NOT NULL,
  source_url text,
  -- Deliberately soft catalog references. An editorial post must not pin
  -- market history; the captured descriptor survives catalog cleanup.
  market_id text NOT NULL,
  outcome_side text CHECK (outcome_side IN ('YES','NO')),
  market_snapshot jsonb,
  author_display_name text,
  author_x_handle text,
  author_avatar_asset_id uuid REFERENCES content_assets(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','removed')),
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  published_xid xid8,
  CHECK (char_length(body) BETWEEN 1 AND 4000),
  CHECK (status <> 'published' OR (
    published_at IS NOT NULL AND published_xid IS NOT NULL AND author_display_name IS NOT NULL
    AND author_x_handle IS NOT NULL AND jsonb_typeof(market_snapshot) = 'object'
    AND market_snapshot IS NOT NULL
  ))
);

CREATE INDEX curated_feed_posts_public_page ON curated_feed_posts(published_at DESC,id DESC)
  WHERE status='published';
CREATE INDEX curated_feed_posts_admin_page ON curated_feed_posts(created_at DESC,id DESC);
CREATE INDEX curated_feed_posts_published_avatar ON curated_feed_posts(author_avatar_asset_id)
  WHERE status='published' AND author_avatar_asset_id IS NOT NULL;
