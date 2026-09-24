// SPEC §11.4 / §19 — PathGuard 公共契约
//   §11.4：realpath + symlink escape + system protected + Windows reserved name

export type PathOpKind = 'read' | 'write' | 'delete';

export interface PathOperation {
  path: string;
  kind: PathOpKind;
  toolName?: string;
}

export type PathVerdictCode =
  | 'ok'
  | 'nonexistent'
  | 'symlink_escape'
  | 'outside_workspace'
  | 'system_protected'
  | 'invalid_name';

export type PathVerdict =
  | { ok: true; resolved: string }
  | { ok: false; code: Exclude<PathVerdictCode, 'ok'> };
