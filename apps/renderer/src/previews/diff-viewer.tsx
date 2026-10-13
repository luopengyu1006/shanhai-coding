import type { ReactNode } from 'react';
import { DiffViewer } from '../components/trace/DiffViewer.tsx';

const ORIGINAL = `export function foo() {
  return 1;
}
`;
const MODIFIED = `export function foo(): number {
  return 42;
}
`;

export function DiffViewerPreview(): ReactNode {
  return (
    <div style={{ maxWidth: 720 }}>
      <DiffViewer original={ORIGINAL} modified={MODIFIED} path="src/foo.ts" />
    </div>
  );
}
