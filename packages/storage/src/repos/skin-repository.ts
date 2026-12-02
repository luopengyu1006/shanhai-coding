import type { DbHandle } from '../db/connection.ts';
import { Repository } from './repository.ts';

export interface SkinRow {
  id: string;
  name: string;
  description: string;
  is_default: number;
  is_active: number;
  source: string;
  tokens_json: string;
  created_at: string;
  updated_at: string;
}

export interface SkinRecord {
  id: string;
  name: string;
  description: string;
  isDefault: boolean;
  isActive: boolean;
  source: 'builtin' | 'ai-generated' | 'user-imported' | 'user';
  tokens: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

function rowToSkin(row: SkinRow): SkinRecord {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    isDefault: row.is_default === 1,
    isActive: row.is_active === 1,
    source: row.source as SkinRecord['source'],
    tokens: JSON.parse(row.tokens_json) as Record<string, string>,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateSkinInput {
  id: string;
  name: string;
  description?: string;
  source?: SkinRecord['source'];
  tokens: Record<string, string>;
}

export class SkinRepository extends Repository {
  constructor(db: DbHandle) {
    super(db);
  }

  list(): SkinRecord[] {
    const rows = this.all<SkinRow>('SELECT * FROM skin ORDER BY created_at DESC');
    return rows.map(rowToSkin);
  }

  getById(id: string): SkinRecord | undefined {
    const row = this.get<SkinRow>('SELECT * FROM skin WHERE id = :id', { id });
    return row ? rowToSkin(row) : undefined;
  }

  getDefault(): SkinRecord | undefined {
    const row = this.get<SkinRow>('SELECT * FROM skin WHERE is_default = 1 LIMIT 1');
    return row ? rowToSkin(row) : undefined;
  }

  getActive(): SkinRecord | undefined {
    const row = this.get<SkinRow>('SELECT * FROM skin WHERE is_active = 1 LIMIT 1');
    return row ? rowToSkin(row) : undefined;
  }

  create(input: CreateSkinInput): SkinRecord {
    const now = new Date().toISOString();
    this.run(
      `INSERT INTO skin (id, name, description, is_default, is_active, source, tokens_json, created_at, updated_at)
       VALUES (:id, :name, :description, 0, 0, :source, :tokens_json, :created_at, :updated_at)`,
      {
        id: input.id,
        name: input.name,
        description: input.description ?? '',
        source: input.source ?? 'user',
        tokens_json: JSON.stringify(input.tokens),
        created_at: now,
        updated_at: now,
      },
    );
    return this.getById(input.id)!;
  }

  update(
    id: string,
    patch: { name?: string; description?: string; tokens?: Record<string, string> },
  ): SkinRecord | undefined {
    const existing = this.getById(id);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    const name = patch.name ?? existing.name;
    const description = patch.description ?? existing.description;
    const tokens = patch.tokens ?? existing.tokens;
    this.run(
      'UPDATE skin SET name = :name, description = :description, tokens_json = :tokens_json, updated_at = :updated_at WHERE id = :id',
      {
        name,
        description,
        tokens_json: JSON.stringify(tokens),
        updated_at: now,
        id,
      },
    );
    return this.getById(id);
  }

  delete(id: string): boolean {
    const result = this.run('DELETE FROM skin WHERE id = :id', { id });
    return result.changes > 0;
  }

  setDefault(id: string): void {
    this.run('UPDATE skin SET is_default = 0', {});
    this.run('UPDATE skin SET is_default = 1 WHERE id = :id', { id });
  }

  setActive(id: string): void {
    this.run('UPDATE skin SET is_active = 0', {});
    this.run('UPDATE skin SET is_active = 1 WHERE id = :id', { id });
  }

  clearActive(): void {
    this.run('UPDATE skin SET is_active = 0', {});
  }
}
