import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  compactTempPaths,
  compactToolPaths,
  expandToolPaths,
} from '../src/index.ts';

test('aliases temp paths in message text and expands them in tool paths', () => {
  const tempDir = '/var/folders/example/T';
  const absolutePath = `${tempDir}/orca-paste-image.png`;

  assert.equal(
    compactTempPaths(`Inspect ${absolutePath}`, tempDir),
    'Inspect $TMPDIR/orca-paste-image.png'
  );
  assert.deepEqual(
    expandToolPaths(
      {
        path: '$TMPDIR/orca-paste-image.png',
        edits: [{ oldText: '$TMPDIR/must-stay-in-source' }],
      },
      tempDir
    ),
    {
      path: absolutePath,
      edits: [{ oldText: '$TMPDIR/must-stay-in-source' }],
    }
  );
});

test('shortens workspace paths without changing source text or outside paths', () => {
  const cwd = '/Users/me/project';

  assert.deepEqual(
    compactToolPaths(
      {
        path: `${cwd}/src/file.ts`,
        tasks: [{ cwd: `${cwd}/app` }],
        edits: [{ oldText: `${cwd}/keep` }],
        projectPath: '/Users/me/other',
      },
      cwd
    ),
    {
      path: 'src/file.ts',
      tasks: [{ cwd: 'app' }],
      edits: [{ oldText: `${cwd}/keep` }],
      projectPath: '/Users/me/other',
    }
  );
});
