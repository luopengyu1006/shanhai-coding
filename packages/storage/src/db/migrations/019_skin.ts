export const MIGRATION_019_SKIN_SQL = `
CREATE TABLE IF NOT EXISTS skin (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_default  INTEGER NOT NULL DEFAULT 0,
  is_active   INTEGER NOT NULL DEFAULT 0,
  source      TEXT NOT NULL DEFAULT 'user' CHECK (source IN ('builtin','ai-generated','user-imported','user')),
  tokens_json TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX idx_skin_default ON skin(is_default);
CREATE INDEX idx_skin_active ON skin(is_active);
`;
